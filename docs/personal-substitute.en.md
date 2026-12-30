# Personal substitute (reply as the owner)

Personal substitute makes owner-identity replies a machine-wide capability: **at most one target Bot per machine**. The feature is off by default. Without a `personalSubstitute` block, existing Bot triggers, tools and reply identities are unchanged.

## Setup

Open **Global Settings → Personal substitute** in the Dashboard. Choose a target Bot, an outbound channel and an inbound source, then configure the triggers. This entry is exclusively for **replying as yourself**. The default plugin route needs one authenticated, ready `imUserBridge` with both `send` and `inbound`. You can save a disabled draft while setting up the bridge.

For a shared team Bot, or when the platform is unbound or has not enabled `im:message.send_as_user`, use the target Bot's **Bot settings → Group auto-reply (as Bot)** instead. Add the Bot to the group and it answers under its own identity without `send_as_user`. The platform probe links directly to that Bot's group auto-reply section; without a selected target, the link opens Bot configuration. This navigation does not change configuration or downgrade a running owner-identity reply to the Bot identity.

**Automatically follow the owner into new groups** lives under **Advanced options**. It only extends live-intake coverage: groups without the Bot can add incremental polling after group-read authorization, so adding the Bot to every new group is no longer a prerequisite.

### Receive through a plugin and reply through the platform

1. For plugin group intake, enable one authenticated plugin with `inbound` for the target Bot and add the allowed group IDs to both allowlists. Native group and DM intake in platform mode do not require this plugin.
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
    "ownerPresencePauseMinutes": 30,
    "readOnlyTools": true,
    "customPrompt": "Be concise. State uncertainty and never make commitments for the owner."
  }
}
```

Enabling requires an explicit `targetBotAppId`. Only that Bot may reply as the owner. Legacy `substituteMode.replyAsOwner` on every other Bot is suppressed with a clear log; Bot-identity substitute replies remain available. A frozen but undelivered owner turn on a non-target Bot fails explicitly instead of changing identity or moving to the new target.

### Migrate legacy settings

The global card and affected Bot page show a migration notice when legacy `replyAsOwner` flags remain. One-click migration:

1. commits the unique global target first, establishing cross-Bot exclusion;
2. explicitly copies the selected Bot's targets, chat lists, keywords, reply mode, signature and related rules;
3. then clears each legacy `replyAsOwner` flag while preserving other per-Bot fields.

Cleanup or online reload failures identify the affected Bots and can be retried. Global exclusion remains active after a partial failure. Migration does not silently switch an already-active global target.

## Visitor tool permissions

The target Bot's **Bot settings → Permissions & security → Visitor tool permissions** offers exactly two modes: **Off (unrestricted)** and **Read-only tools**. AI Twin shows the effective target-Bot policy, read-only support and a deep link; it does not maintain a second tool-policy switch.

- **Off (unrestricted):** verified internal visitors use ordinary tool permissions. Changing read-only to Off, enabling an unrestricted substitute target, or moving that policy to another Bot requires explicit confirmation.
- **Read-only tools:** reuses the six hard read-only categories, session-frozen admission and output-delivery-journal idempotency. Only an authenticated internal owner can be exempt; display names, forwards, quotes and message text are not owner evidence. See [Owner-identity replies and read-only tools](./substitute-owner-read-only.en.md) for supported launch combinations.

When the Bot's `guestToolPolicy` is absent, legacy `tieredAccessEnabled: true`, the legacy default DM approval behavior, and a missing/true `readOnlyTools` all resolve to read-only rather than Off. Reading `guestToolPolicy: "tiered"` from an old `bots.json` likewise fails closed to `readonly` without preventing startup; new API writes of that retired value are explicitly rejected. The retired global key is removed on the next global-config save; Unique-owner constraints from either legacy Bot or global approval configuration are retained as the `legacyUniqueOwnerRequired` compatibility marker, which only tightens owner exemption and never activates an approval workflow. Once a Bot policy is saved explicitly, `guestToolPolicy` is authoritative.

`enableDm` controls human-DM intake only; it does not select a tool mode. Enabling DMs expands the substitute audience and requires confirmation even when visitors remain read-only. External chats, external contacts and chats with unknown internal/external status always use the reduced hard read-only boundary; with `allowExternal=false`, they are rejected instead.

## Scenes and chat scope

- `enableGroup`: regular and topic groups; default `true`.
- `enableDm` controls person-to-person DMs and defaults to `true`. It requires an available DM reader and covers verified owner self-chat and internal colleague DMs. External contacts remain separately controlled by `allowExternal`. The Bot handles its own DMs separately.
- `chatScope` accepts `all` (default), `allowlist`, or `blocklist` and applies uniformly to groups and DMs. The config reader also accepts `whitelist` as an alias for `allowlist`.
- `chats`: the shared group and DM allowlist used by `allowlist`.
- `excludedChats`: the shared hard deny-list for groups and DMs. It always wins over the allowlist and cannot be overridden by `/substitute on`, a custom resume command, or duty mode.
- Topic groups and follow-ups in existing active topic sessions are always enabled.
- `replyMode` accepts `thread` or `quote` and defaults to `quote`.
- `dmReplyMode` independently selects `plain`, `quote`, or `thread` for DMs. Omit it to preserve existing behavior. Native threads keep their root. A quoted message alone does not establish a thread.
- `ownerDmStreamingCard`: push a live streaming progress card to the **target Bot ↔ owner DM**; default `true`. The Dashboard exposes only this single positive toggle. The legacy `disableControlCard: true` setting also disables it. Turning it off disables the legacy static control card too rather than falling back to that card.
- `disableControlCard`: legacy negative compatibility field. It is equivalent to `ownerDmStreamingCard: false` when read. The single Dashboard toggle updates both fields, so two conflicting switches never appear.

## Live intake with the Bot and polling without it

With platform delivery, AI Twin and groups enabled, and no explicit `inboundTransport: "plugin"` pin, native group intake activates automatically. There is no separate group mode to choose:

- **Bot in the group:** live WebSocket intake applies. `PersonalSubstituteNativeGroupMembership` maintains authoritative Bot membership from the group roster and WebSocket join/leave events.
- **Bot absent:** the private Bot incrementally reads group messages with the owner's user token. Later joins/leaves switch the intake path. `PersonalSubstituteMessageDedupLedger` deduplicates across ingress paths so an overlap cannot answer twice.
- **Private-Bot group read scopes** offers one incremental authorization for exactly four zero-approval scopes: `im:chat:read`, `im:message.p2p_msg:get_as_user`, `im:message.group_msg:get_as_user`, and `im:message.reactions:write_only`. It never requests `im:message.send_as_user`; final replies still use the central platform's owner-send grant. Missing read authorization prevents polling, while missing send authorization fails delivery closed.
- **Automatically follow the owner into new groups** is under **Advanced options**. It extends live-intake coverage only and is not a prerequisite for polling groups without the Bot.

These real browser captures use fictional Bot, identity and authorization data. They show the simplified main panel, the configuration-time alternative when `send_as_user` is unsupported, and per-Bot group auto-reply in light/dark themes:

| Scene | Light | Dark |
| --- | --- | --- |
| AI Twin main panel (automatic follow is under Advanced) | ![AI Twin main panel (light)](./assets/ai-twin-config-ia/ai-twin-main-light.png) | ![AI Twin main panel (dark)](./assets/ai-twin-config-ia/ai-twin-main-dark.png) |
| Group auto-reply guidance without send_as_user | ![Group auto-reply fallback (light)](./assets/ai-twin-config-ia/ai-twin-send-unsupported-light.png) | ![Group auto-reply fallback (dark)](./assets/ai-twin-config-ia/ai-twin-send-unsupported-dark.png) |
| Per-Bot group auto-reply and legacy migration notice | ![Per-Bot group auto-reply (light)](./assets/ai-twin-config-ia/bot-group-auto-reply-light.png) | ![Per-Bot group auto-reply (dark)](./assets/ai-twin-config-ia/bot-group-auto-reply-dark.png) |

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
- The first authorized poll sets the owner's baseline. A chat discovered later starts there or at a more recent archived watermark. A daemon restart resumes the cursor. Disabling and re-enabling native DMs sets a new baseline. The server advances `nativeP2pEpoch` on activation, explicit `enableDm` disable, Bot changes and owner changes. Browsers cannot rewind it. A configuration read failure pauses polling and preserves backoff for the same epoch. The `0600` JSON file stores identifiers, chat metadata, timestamps and paging state. It excludes message bodies and access tokens.
- The poller marks messages pending before daemon ingress. A native turn records `native_p2p_admissions` in the same SQLite transaction as the Session, FIFO or opening write. For a live worker, the frozen input first enters `queuedActivationTail`. The FIFO can recover admitted inputs in order even if the worker exits before IPC or a queue receipt.
- The poller writes conclusive outcomes, including policy refusals, to `native_p2p_settlements` in SQLite before updating the JSON cursor. Recovery repairs the cursor if either an admission or a settlement exists. Redelivery requires both to be absent. Lookup failures stop processing. If an old delivery completes after restart, its settlement survives and the old round cannot write its message ID or page token to the new cursor.
- Only `text` / `post` text turns execute today. Images, files, media, and messages containing those attachments settle explicitly as unsupported instead of creating an empty prompt. Attachments still pass through echo suppression, owner-presence, pause, and sender-policy observation, so an owner's attachment opens the same presence window as owner text. Native intake yields only in-scope, trigger-eligible Bot WebSocket DM candidates so one request cannot execute twice; other direct Bot DMs keep their ordinary route. Both owners and colleagues need a valid prefix for native DMs to prevent ordinary conversations from triggering a turn.
- Native direct-P2P keeps the legacy `replyMode`; `thread` maps to `plain` there. The newer `dmReplyMode` preference applies only to generic bridge DMs and cannot override the native choice. Direct DMs always use `chatId` as their session anchor: ordinary follow-ups without a root and follow-ups carrying quote/reply markers continue in the same chat session, including after a daemon restart. Only an explicit `chatMode=topic` is isolated by its topic root. Read-only and unrestricted policies keep their own lanes without changing direct-DM continuity. Initial admission and daemon revalidation share one reply planner.
- Message pagination persists the page token and keeps the original `start_time`. An invalid token resets only page progress, preserving pending and settled IDs. Settled IDs deduplicate the overlapping second, and `PersonalSubstituteMessageDedupLedger` covers duplicate arrivals across ingress paths. The JSON file normally keeps 200 cursors per owner. Interrupted work and the active window may temporarily exceed that limit. SQLite archives the watermark and remaining settled IDs before eviction.
- Each round starts with the most active chats and reads at most one more discovery page if fewer than 20 DMs qualify. It checks up to 20 DMs serially, with at most two message pages per chat. Eligible chats keep their place until attempted. A chat in backoff uses no slot. If global rate limiting or exhausted network retries interrupts recovery, the round ends immediately. The next round with a ready active chat outside recovery reads one such chat first. If the same configuration is temporarily unreadable, the unread order and the reserved priority opportunity are preserved.
- Normal polling intervals increase when idle, from 1 to 15 seconds by default. Rate limits, server failures and network errors use exponential backoff with jitter, capped at 60 seconds by default. Ordinary per-chat and ingress failures affect only that chat. Global rate limits, revocation, configuration errors and stop end the round. Stopping cancels timers and in-flight requests.
- Missing private-Bot read/reaction scopes stop before token resolution or OpenAPI access. In platform mode, a missing central `send_as_user` grant also fails final delivery closed. Provider rejection or revocation stops provider polling until the local grant changes. There is no silent retry storm and no fallback to a Bot or another user identity.
- Existing owner-presence pause, manual pause, read-only policy, and isolated session lanes still apply. Before either platform or private-Bot delivery, Botmux records echo evidence under the target private Bot's `larkAppId`, chat, exact body fingerprint, and owner identity. If that evidence cannot be persisted, every native payload type fails before the provider POST rather than risking an echo loop. The native poller suppresses the recorded echo before triggering; speech written personally by the owner still starts the configured presence window.
- The source conversation still receives no Bot streaming progress card or legacy static control card. With `ownerDmStreamingCard` enabled by default, native private-Bot DMs, native groups without the Bot, plugin-bridge intake, and AI Twin turns in groups containing the Bot all use one owner-DM live card. The target Bot calls `sendUserMessage` only for the uniquely resolved owner `openId`; later progress uses the existing `updateMessage` PATCH pipeline. A missing, non-app-scoped, or ambiguous owner identity fails closed—never to the other person's DM, a colleague group, or any source conversation. The card identifies `DM · sender` or `Group · name (sender)`, includes a truncated first-line question, and reuses live tool/output progress, status, elapsed time, and usage. Terminal, stop, close, and fold callbacks route by exact `sessionId + messageId + nonce` and revalidate that the operator is this turn's owner. Terminal buttons never embed read/write capability URLs. A token-free SSO link is offered only when platform binding and the frozen owner union can be verified; the proxy rejects forwarded access by any other identity. Compact, restart, model, and custom commands stay outside the owner-card control allowlist. Final owner delivery closes the card as “Replied as the owner” or “Owner reply failed: concise reason”, bound to the actual DM publication proof with bounded retries, pending retention, ACK cleanup, and startup reconciliation. Each turn retains its actual DM publication proof, so a newer turn does not discard a late outcome for an older card. Recovery walks every unacknowledged receipt and settles its exact detached card. A replacement outcome is persisted before its attempt replaces the old one; a recall or terminal PATCH confirmed as withdrawn or expired releases the corresponding receipt. The existing tiered approval flow keeps its dedicated owner approval card and authorization state machine rather than adding a second ordinary streaming card. Card POST/PATCH failures are logged and degraded without blocking the answer or adding a source-chat card.
- No Bot streaming, progress-status, or substitute control card is sent. With `nativeP2pReactionReceipts !== false`, Botmux manages status reactions across every personal-substitute path (native DMs/groups, pure-inbound plugins, and Bot WebSocket) using the private Bot's owner `user_access_token` (requiring `im:message.reactions:write_only` or `im:message`; Feishu only requires the owner user to be in the chat, not the private Bot). Processing adds `nativeP2pReactionEmoji` (default `Get`), and confirmed final delivery removes that marker by its exact `reaction_id` and adds `nativeP2pDoneReactionEmoji` (default `DONE`; set to `""` to disable done reactions, or set equal to the processing emoji to retain it in place without a delete/re-add). Failures, timeouts, cancellations, empty/suppressed replies, and unexpected worker exits remove only the processing marker without adding a done reaction and never fall back to the Bot identity. Missing scopes or API failures skip gracefully without blocking the answer. The final answer defaults to a Markdown rich-text `post` quote reply as the owner: `owner-platform-send.ts` sends it in platform mode, while `owner-bot-user-send.ts` sends it in plugin/native mode. Headings, tables and bold text adjacent to Chinese punctuation are normalized for Feishu, a configured signature remains a separate final quote block, and bare `<at>` text is neutralized. Oversized posts use the existing text fallback, with durable echo evidence for the exact request body, instead of turning into an unsupported `reply.md` attachment on this native path.

These browser captures use entirely fictional Bot, identity, and authorization data. They cover light/dark themes, desktop/narrow layouts, and ready/missing scope states:

| Light | Dark |
| --- | --- |
| ![Native DM ready (light)](./images/personal-substitute-native-p2p-ready-light.png) | ![Native DM ready (dark)](./images/personal-substitute-native-p2p-ready-dark.png) |
| ![Native DM authorization required (narrow, light)](./images/personal-substitute-native-p2p-unauthorized-light.png) | ![Native DM authorization required (narrow, dark)](./images/personal-substitute-native-p2p-unauthorized-dark.png) |

## Reply format and progress reminders

These options apply to native intake and verified plugin questions with platform replies, including unprefixed requests allowed by policy. Self-chat replies answer directly. Before delivery, Botmux removes redundant introductions and raw mention tags and applies the configured signature once.

The default reply format rendered in light and dark themes:

| Light | Dark |
| --- | --- |
| ![Default Markdown post (light)](./images/personal-substitute-reply-format-default-light.png) | ![Default Markdown post (dark)](./images/personal-substitute-reply-format-default-dark.png) |

- Omitting `replyFormat` defaults to a Markdown rich-text post (`post`). Explicit `legacy` retains the existing literal-body format, and `card` selects a static card. Posts support emphasis, strikethrough, inline/fenced code, lists, quotes, links and rules; headings and tables become compact readable text first. With explicit or resolved inline `@` mentions, only those lines use controlled `at` / `text` / `a` nodes; other paragraphs remain independent Markdown rows, and `md` never shares a row with those structured nodes. Cards show the conclusion first and collapse recognized detail sections. Narrow tables render natively and wide tables use labeled rows. Before sending, Botmux checks the 30,000-byte request limit, 200 elements and four native tables. It can fall back to rich text, then plain text. An uncertain send stops automatic retries.
- Set `progressReminderSec` to an integer from 0 to 7200. The default is 0 (disabled); use a positive value to enable reminders. A running request with no substantive reply can receive one reminder in the original conversation or thread.
- Botmux manages personal-substitute status reactions directly with the private Bot's owner `user_access_token` instead of requiring plugin `react` support (pure `["status", "inbound"]` plugins work seamlessly). Acceptance adds `nativeP2pReactionEmoji` (default `Get`) and removes it only by the exact reaction ID returned for this turn. Only confirmed final delivery earns `nativeP2pDoneReactionEmoji` (default `DONE`, or omitted when set to `""`). Reminders, failures and cancellations leave the request unmarked as complete.

## Trigger rules

With plugin intake and platform delivery, the bound owner can ask a prefixed question directly in an eligible internal group. Bot WebSocket routing yields to plugin questions. Explicit Bot mentions keep their ordinary route. When all internal groups are enabled, colleagues must start with a real mention of the owner and a complete prefix by default. Unprefixed questions still require the leading mention in an internal group. Older plugins only match shared prefixes. Use a reader supporting the [new policy fields](plugin-im-user-bridge.md) for independent scene rules and unprefixed questions.

The platform sender records a claim for the original message and delivery phase before sending. Replays reuse confirmed receipts. Check the original conversation if a timeout, disconnect, server error or interrupted request leaves delivery uncertain. Botmux will neither resend automatically nor switch channels. Optional user status reactions are managed directly via the private Bot's owner token: only the current turn's acknowledged processing reaction ID is removed, and confirmed final delivery marks the configured done emoji (default `DONE`, or skipped when set to `""`).

A group trigger requires both an explicit owner mention and a prefix by default:

```text
@Owner /ai How should we answer this?
```

The model receives `How should we answer this?` without `/ai`. A prefix must be a complete leading token: `/ai` matches neither `/aix` nor `/ai-pause`. Prefix removal affects only model input; `/ai /stop` cannot become a management command.

- `requireMention`: require an owner mention in groups; default `true`. Set false to allow prefix-only routing.
- `triggerPrefixes` defaults to `['/ai', '!ai']`. Separate tokens with commas or whitespace. Built-in commands, `/substitute` and pause/resume commands are reserved. Saving `[]` deactivates the corresponding requirement until prefixes are added again. Omitting the field retains the defaults.
- `groupTriggerPrefixes` / `dmTriggerPrefixes`: independent group and DM overrides. An explicit `[]` relaxes only that scene. Legacy configurations without either split field fall back per scene to `triggerPrefixes`, preserving behavior.
- `groupRequirePrefix`: require a prefix in groups; default `true`.
- `dmRequirePrefix` defaults to `true`. With plugin intake and platform replies, clear DM prefixes or turn off the requirement to allow internal colleagues to ask directly with matching `p2pPeer` evidence. Ordinary owner-to-colleague messages do not qualify. For self chat, bind the chat ID, allow owner questions in the plugin and set the same fixed single-line signature on both sides. Ordinary notes may trigger a turn. Slash-prefixed self messages, pause/resume commands and signature echoes are excluded.
- Unprefixed plugin requests require internal chats and `allowExternal` turned off. Missing or stale policies, identity mismatches, forwards and attachments are rejected. Chat scope, sender filters, pauses, body keywords and visitor read-only policy still apply. Keyword matching excludes leading mentions and the trigger prefix.
- `keywords`: optional case-insensitive substring filter with the same semantics as legacy substitute keywords.
- `trustedSenderOpenIds` and duty windows can relax prefix requirements on Bot WebSocket. Mentions, permissions, read-only restrictions, exclusions and external chat limits still apply. Neither exemption overrides required scene prefixes for plugin intake with platform replies.
- `ignoredSenderOpenIds`: always ignore these senders.
- `ignoreMentionsBetweenTargets`: suppress trigger loops between configured targets.

## Duty mode, owner presence and manual pause

```json
{
  "dutyMode": {
    "enabled": true,
    "until": 1780000000000,
    "allowMentionWithoutPrefix": true,
    "allowDmWithoutPrefix": false
  },
  "ownerPresencePauseMinutes": 30,
  "explicitPrefixBypassesPresencePause": true,
  "pauseCommand": "/ai-pause",
  "resumeCommand": "/ai-resume"
}
```

- On Bot WebSocket, duty mode can independently relax the group-mention prefix and DM prefix requirements. `until` is epoch milliseconds; the next message at or after that instant uses ordinary gates again, with no restart.
- `ownerPresencePauseMinutes=0` (the default) disables presence silence. A positive value silences that chat for the configured number of minutes after the owner speaks. Original event timestamps are used, so replaying history cannot create a new silence window.
- `explicitPrefixBypassesPresencePause=true` (default) lets another person explicitly trigger during the window (mention + prefix in groups). It never bypasses manual pause, deny-lists, authorization or external-chat policy.
- Pause/resume commands are optional and exact-match. They require both the configured owner identity and existing operate permission. Manual pause is persisted per Bot + chat and cannot be bypassed by an explicit prefix. Resume does not erase owner-presence history or other rules.

The effective precedence is: **deny-list/authorization/safety → manual pause → owner presence (with the optional explicit-trigger bypass) → duty/trusted-sender prefix relaxation → ordinary mention, prefix and keyword gates**.

## Custom prompt, signature and read-only safety

- `customPrompt`: injected only into a personal-substitute trigger turn, for persona, tone, answering principles and refusal boundaries; maximum 4000 characters. Newlines and tabs are allowed for formatting; other control characters are rejected. Dashboard **Customization → Personal substitute trigger turn** renders the saved prompt through the production prompt builder.
- `personalSubstitute.ownerSendSignature` controls the signature on replies from the machine-wide personal substitute. Omitting the field uses the built-in signature `本条消息由AI回答` (“This message was answered by AI”). Clearing the field in the Dashboard and saving, or explicitly setting it to `""`, disables the signature. Enter a custom signature to use it instead. The personal substitute never inherits `steward.ownerSendSignature`.
  - If you use plugin intake with platform replies and allow unprefixed DMs, keep a fixed, single-line signature without variables so the substitute can recognize its own replies in self-chat.
  - The signature template is frozen for each turn; variables render from that turn's reply snapshot. If the reply already ends with that signature, the platform skips appending it. A signed owner-bridge answer neither re-triggers the substitute nor counts as active owner speech. Successfully delivered bridge message IDs are also retained as bounded persistent evidence, so a later signature change cannot make an old answer trigger again. If that separate evidence write fails, the process keeps an in-memory fence and can also recover the ID read-only from the output-delivery-journal's delivered receipt without resending.
- `guestToolPolicy`: the target Bot supports exactly `off | readonly`. `readonly` reuses the six hard read-only categories, owner exemption, session-frozen admission and output-delivery-journal idempotency. See [Owner-identity replies and read-only tools](./substitute-owner-read-only.en.md) for supported launch combinations. Existing ordinary sessions are never retroactively converted into personal-substitute sessions. Legacy `personalSubstitute.readOnlyTools` and retired approval markers provide only a fail-closed compatibility fallback while the Bot field is absent.

## External chats

- `allowExternal=false` (default): external chats, external contacts, and chats that cannot prove `external === false` stay silent.
- `allowExternal=true` permits external chats and always uses reduced read-only tools. Even under an explicit Off policy, external or unknown AI Twin turns remain hard read-only; owner identity does not exempt this boundary.

## Compatibility and live reload

- While `personalSubstitute.enabled !== true`, legacy per-Bot `substituteMode.replyAsOwner` retains its previous behavior for installations that have not migrated.
- With a valid active global target, that Bot uses the global policy. Other Bots lose only owner-identity delivery; Bot-identity substitute replies remain.
- Existing global-config snapshots and BotRegistry hot reload apply changes without a restart. If a frozen owner turn no longer satisfies the global target, delivery fails closed rather than silently changing identity.
- Historical `nativeP2pEnabled`, split prefixes, and reaction settings remain readable and writable. Platform mode uses only `enabled` and `enableDm` to activate native intake, so a historical `nativeP2pEnabled: false` no longer hides a second required switch. Plugin mode retains that field as an explicit switch; omission preserves plugin bridging. Each native turn freezes its intake source separately from its final owner-delivery channel, so later configuration or group-transport changes cannot change its identity or destination.

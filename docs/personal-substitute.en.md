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
    "tieredAccessEnabled": false,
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

## Separate owner and guest access

`personalSubstitute.tieredAccessEnabled` defaults to `false`. New installations no longer edit this switch on the AI Twin page. Open the target Bot's **Bot settings → Permissions & security → Visitor tool permissions** and choose Off, Read-only tools or Tiered approvals. AI Twin shows only the effective target-Bot policy, CLI capability hints and a deep link.

When the Bot's `guestToolPolicy` is absent, legacy `tieredAccessEnabled: true` (including the legacy `all_internal_human` DM rule) still selects tiered approvals, and a missing/true legacy `readOnlyTools` still selects read-only. Upgrades never reinterpret those restrictions as Off. Saving any mode on the Bot page makes `guestToolPolicy` authoritative while retaining the old fields for downgrade recovery. Selecting Off, moving from read-only to tiered, or enabling an unrestricted substitute target requires explicit confirmation.

1. Choose a standalone local CLI, an explicit model and a trusted working directory. Bind exactly one human owner with an `openId` issued by the selected Bot's app. Display names, forwarded messages, quotes and message text cannot prove identity.
2. For `transport: "platform"`, supply the same owner's `unionId`. With no inbound override, only groups are supported. The transport requires a bound platform that supports sending as the owner and valid authorization from that owner. The Dashboard checks readiness when saving. Tiered delivery checks identity and authorization again before sending and stops if verification fails.
3. Review the selected CLI's tiered-access capability and login hints. The Dashboard asks for confirmation when enabling tiered access, switching the active Bot under this policy or restoring broader tool access. Cancel to discard the save. Unique-owner binding, PreToolUse, combined sensitive-read/write approval and delivery-time verification retain their existing semantics.

In a verified internal chat, the bound owner uses a separate owner session. Each question from another verified user starts a fresh guest session. The guard permits recognized ordinary reads and pauses sensitive reads, writes and unclear actions that reach it. After replying with shareable findings, Botmux sends one private approval card to the owner for all pending actions. Questions starting with `/discuss` allow discussion and ordinary reads only, without approval requests.

Use the card to approve once, reject or cancel. In a group you can also reply in the original topic with `/ok <task ID>`, `/reject <task ID>` or `/cancel <task ID>`. Omit the ID only when exactly one pending task matches. A requester may only cancel their own request in the original topic. Pending requests expire after 15 minutes by default. Approval starts a separate session that checks the tool, target, parameters and workspace for each operation. Each grant is single-use. A wider scope requires fresh approval. Other users and later questions inherit no grants. If execution is interrupted or times out with an uncertain outcome, check the result manually. Botmux does not retry the operation.

### Tool coverage and risks

| Entry | Checks before execution |
| --- | --- |
| Codex App | Native approval requests and PreToolUse callbacks delivered locally |
| Codex CLI, Claude Code | Native PreToolUse with the CLI's sandbox or permissions |
| Antigravity, some plugin or ACP entries | Partial coverage. An agy user hook can fail open |
| Linbo and other prompt-only entries | The model reports actions for core approval. No hard pre-execution block |
| Entries without independent sessions | Activation or launch fails without falling back to the owner's terminal |

**Remote tools that skip callbacks may write before approval, even with the sentinel enabled.** For strict read-only access, keep the [existing read-only mode](./substitute-owner-read-only.en.md). Most native guest processes retain the host `HOME` so trusted business CLIs can use existing logins. Botmux filters inherited variables, blocks direct requests for credential and session directories, and does not switch accounts on permission errors. Linbo uses temporary `HOME` and XDG directories, so logins stored only in the host home are unavailable. Use accounts with appropriate permissions and directories suitable for guests. Without a configured working directory each Bot gets a separate directory under `~/.botmux-workspaces/`.

### Optional daemon environment variables

| Variable | Default and use |
| --- | --- |
| `BOTMUX_GUEST_SENTINEL_MODULE` | Off when unset. Absolute path to the [optional sentinel](../plugins/guest-sentinel/README.md) module `sentinel.mjs`. Its `guard` export can only tighten core decisions |
| `BOTMUX_GUEST_TOOLS_MODULE` | No extra connector by default. Absolute path to a trusted module exporting `createGuestTools`. Native queries work without it |
| `BOTMUX_GUEST_PUBLIC_WORKSPACE` | No published snapshot by default. Absolute path to a protected JSON file with `appId`, `chatIds` and a `files` map of public text keyed by `repo/relative-path` |
| `BOTMUX_GUEST_AGY_PRINT_TIMEOUT_SECONDS` | agy print timeout in seconds. Default and maximum 360. Integers from 1 to 360 are valid. Other values use the default |

Modules run with daemon privileges. Administrators should load them only from trusted directories. Files must belong to the current user or root, with no symlinks or group or world write access. Restart the daemon after replacing modules or snapshots and resubmit affected requests.

## Scenes and chat scope

- `enableGroup`: regular and topic groups; default `true`.
- `enableDm` controls person-to-person DMs and defaults to `true`. It requires an available DM reader and covers verified owner self-chat and internal colleague DMs. External contacts remain separately controlled by `allowExternal`. The Bot handles its own DMs separately.
- `chatScope` accepts `all` (default), `allowlist`, or `blocklist` and applies uniformly to groups and DMs. The config reader also accepts `whitelist` as an alias for `allowlist`.
- `chats`: the shared group and DM allowlist used by `allowlist`.
- `excludedChats`: the shared hard deny-list for groups and DMs. It always wins over the allowlist and cannot be overridden by `/substitute on`, a custom resume command, or duty mode.
- Topic groups and follow-ups in existing active topic sessions are always enabled.
- `replyMode` accepts `thread` or `quote` and defaults to `quote`.
- `dmReplyMode` independently selects `plain`, `quote`, or `thread` for DMs. Omit it to preserve existing behavior. Native threads keep their root. A quoted message alone does not establish a thread.
- `disableControlCard`: suppress the existing substitute control card.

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

Native DM separates **reading/reactions** from **final owner delivery**. The local daemon always uses the owner's `user_access_token` on the private Bot to read DMs and add/remove the processing reaction. Final replies use either the central platform or the private Bot according to the outbound mode, never falling back to the Bot identity after an authorization failure.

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
    "nativeP2pReactionEmoji": "Get"
  }
}
```

Polling and delivery guarantees:

- Discovery uses `GET /open-apis/im/v1/chats` with user identity, `types=p2p`, and active-time descending order. Incremental reads use `GET /open-apis/im/v1/messages` with `container_id_type=chat` and creation-time ascending order. Only rows explicitly marked `chat_mode=p2p` with verified internal/external metadata are accepted; groups never enter this path.
- The first authorized poll sets the owner's baseline. A chat discovered later starts there or at a more recent archived watermark. A daemon restart resumes the cursor. Disabling and re-enabling native DMs sets a new baseline. The server advances `nativeP2pEpoch` on activation, explicit `enableDm` disable, Bot changes and owner changes. Browsers cannot rewind it. A configuration read failure pauses polling and preserves backoff for the same epoch. The `0600` JSON file stores identifiers, chat metadata, timestamps and paging state. It excludes message bodies and access tokens.
- The poller marks messages pending before daemon ingress. A native turn records `native_p2p_admissions` in the same SQLite transaction as the Session, FIFO or opening write. For a live worker, the frozen input first enters `queuedActivationTail`. The FIFO can recover admitted inputs in order even if the worker exits before IPC or a queue receipt.
- The poller writes conclusive outcomes, including policy refusals, to `native_p2p_settlements` in SQLite before updating the JSON cursor. Recovery repairs the cursor if either an admission or a settlement exists. Redelivery requires both to be absent. Lookup failures stop processing. If an old delivery completes after restart, its settlement survives and the old round cannot write its message ID or page token to the new cursor.
- Only `text` / `post` text turns execute today. Images, files, media, and messages containing those attachments settle explicitly as unsupported instead of creating an empty prompt. Attachments still pass through echo suppression, owner-presence, pause, and sender-policy observation, so an owner's attachment opens the same presence window as owner text. Native intake yields only in-scope, trigger-eligible Bot WebSocket DM candidates so one request cannot execute twice; other direct Bot DMs keep their ordinary route. Both owners and colleagues need a valid prefix for native DMs to prevent ordinary conversations from triggering a turn.
- Native direct-P2P keeps the legacy `replyMode`; `thread` maps to `plain` there. The newer `dmReplyMode` preference applies only to generic bridge DMs and cannot override the native choice. Direct DMs always use `chatId` as their session anchor: ordinary follow-ups without a root and follow-ups carrying quote/reply markers continue in the same chat session, including after a daemon restart. Only an explicit `chatMode=topic` is isolated by its topic root. Read-only/tiered access keeps its own lane without changing direct-DM continuity. Initial admission and daemon revalidation share one reply planner.
- Message pagination persists the page token and keeps the original `start_time`. An invalid token resets only page progress, preserving pending and settled IDs. Settled IDs deduplicate the overlapping second, and `PersonalSubstituteMessageDedupLedger` covers duplicate arrivals across ingress paths. The JSON file normally keeps 200 cursors per owner. Interrupted work and the active window may temporarily exceed that limit. SQLite archives the watermark and remaining settled IDs before eviction.
- Each round starts with the most active chats and reads at most one more discovery page if fewer than 20 DMs qualify. It checks up to 20 DMs serially, with at most two message pages per chat. Eligible chats keep their place until attempted. A chat in backoff uses no slot. If global rate limiting or exhausted network retries interrupts recovery, the round ends immediately. The next round with a ready active chat outside recovery reads one such chat first. If the same configuration is temporarily unreadable, the unread order and the reserved priority opportunity are preserved.
- Normal polling intervals increase when idle, from 1 to 15 seconds by default. Rate limits, server failures and network errors use exponential backoff with jitter, capped at 60 seconds by default. Ordinary per-chat and ingress failures affect only that chat. Global rate limits, revocation, configuration errors and stop end the round. Stopping cancels timers and in-flight requests.
- Missing private-Bot read/reaction scopes stop before token resolution or OpenAPI access. In platform mode, a missing central `send_as_user` grant also fails final delivery closed. Provider rejection or revocation stops provider polling until the local grant changes. There is no silent retry storm and no fallback to a Bot or another user identity.
- Existing owner-presence pause, manual pause, read-only/tiered access, and isolated session lanes still apply. Before either platform or private-Bot delivery, Botmux records echo evidence under the target private Bot's `larkAppId`, chat, exact body fingerprint, and owner identity. If that evidence cannot be persisted, every native payload type fails before the provider POST rather than risking an echo loop. The native poller suppresses the recorded echo before triggering; speech written personally by the owner still starts the configured presence window.
- No Bot streaming, progress-status, or substitute control card is sent. With `nativeP2pReactionReceipts !== false`, processing continues to use the private Bot's owner token to add `nativeP2pReactionEmoji` (default `Get`), and completion removes only that marker—even when the final answer uses the platform. It never switches to the plugin reaction gateway. Reaction failures are logged without blocking the answer. The final answer defaults to a Markdown rich-text `post` quote reply as the owner: `owner-platform-send.ts` sends it in platform mode, while `owner-bot-user-send.ts` sends it in plugin/native mode. Headings, tables and bold text adjacent to Chinese punctuation are normalized for Feishu, a configured signature remains a separate final quote block, and bare `<at>` text is neutralized. Oversized posts use the existing text fallback, with durable echo evidence for the exact request body, instead of turning into an unsupported `reply.md` attachment on this native path.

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
- Set `progressReminderSec` to an integer from 0 to 7200. The default is 0 (disabled); use a positive value to enable reminders. A running request with no substantive reply can receive one reminder in the original conversation or thread. Waiting for approval suppresses reminders. Eligible initial guest turns with reminders enabled have a 420-second deadline. A longer reminder interval does not extend that deadline.
- With optional `react` support, the plugin adds `OnIt` on acceptance. Botmux removes it only by the reaction ID returned for this turn. Only confirmed final delivery earns `DONE`. Reminders, pending approvals, failures and cancellations leave the request unmarked as complete.

## Trigger rules

With plugin intake and platform delivery, the bound owner can ask a prefixed question directly in an eligible internal group. Bot WebSocket routing yields to plugin questions. Explicit Bot mentions keep their ordinary route. When all internal groups are enabled, colleagues must start with a real mention of the owner and a complete prefix by default. Unprefixed questions still require the leading mention in an internal group. Older plugins only match shared prefixes. Use a reader supporting the [new policy fields](plugin-im-user-bridge.md) for independent scene rules and unprefixed questions.

The platform sender records a claim for the original message and delivery phase before sending. Replays reuse confirmed receipts. Check the original conversation if a timeout, disconnect, server error or interrupted request leaves delivery uncertain. Botmux will neither resend automatically nor switch channels. Optional reactions remove only the current turn's acknowledged `OnIt` and mark `DONE` after confirmed final delivery.

A group trigger requires both an explicit owner mention and a prefix by default:

```text
@Owner /ai How should we answer this?
```

The model receives `How should we answer this?` without `/ai`. A prefix must be a complete leading token: `/ai` matches neither `/aix` nor `/ai-pause`. Prefix removal affects only model input; `/ai /stop` cannot become a management command.

- `requireMention`: require an owner mention in groups; default `true`. Set false to allow prefix-only routing.
- `triggerPrefixes` defaults to `['/ai', '!ai']`. Separate tokens with commas or whitespace. Built-in commands, `/substitute`, `/ok`, `/reject`, `/cancel` and pause/resume commands are reserved. Saving `[]` deactivates the corresponding requirement until prefixes are added again. Omitting the field retains the defaults.
- `groupTriggerPrefixes` / `dmTriggerPrefixes`: independent group and DM overrides. An explicit `[]` relaxes only that scene. Legacy configurations without either split field fall back per scene to `triggerPrefixes`, preserving behavior.
- `groupRequirePrefix`: require a prefix in groups; default `true`.
- `dmRequirePrefix` defaults to `true`. With plugin intake and platform replies, clear DM prefixes or turn off the requirement to allow internal colleagues to ask directly with matching `p2pPeer` evidence. Ordinary owner-to-colleague messages do not qualify. For self chat, bind the chat ID, allow owner questions in the plugin and set the same fixed single-line signature on both sides. Ordinary notes may trigger a turn. Slash-prefixed self messages, pause/resume commands, approval commands and signature echoes are excluded.
- Unprefixed plugin requests require internal chats and `allowExternal` turned off. Missing or stale policies, identity mismatches, forwards and attachments are rejected. Chat scope, sender filters, pauses, body keywords and guest approvals still apply. Keyword matching excludes leading mentions and the trigger prefix.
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
- `ownerSendSignature`: optional owner-reply suffix; blank inherits the steward signature. The existing idempotent append layer is used, and the signature is frozen per exact turn. A signed owner-bridge answer neither re-triggers the substitute nor counts as active owner speech. Successfully delivered bridge message IDs are also retained as bounded persistent evidence, so a later signature change cannot make an old answer trigger again. If that separate evidence write fails, the process keeps an in-memory fence and can also recover the ID read-only from the output-delivery-journal's delivered receipt without resending.
- `guestToolPolicy`: the target Bot's `off | readonly | tiered` selection is the only new configuration entry. `readonly` reuses the six hard read-only categories, owner exemption, session-frozen admission and output-delivery-journal idempotency. The `tiered` approval workflow applies only to AI Twin turns; when AI Twin is not enabled, ordinary visitor sessions fail closed to read-only tools rather than allowing writes without an approval workflow. See [Owner-identity replies and read-only tools](./substitute-owner-read-only.en.md) for supported launch combinations. Existing ordinary sessions are never retroactively converted into personal-substitute sessions. Legacy `personalSubstitute.readOnlyTools` is only a compatibility fallback while the Bot field is absent.

## External chats

- `allowExternal=false` (default): external chats, external contacts, and chats that cannot prove `external === false` stay silent.
- `allowExternal=true` permits external chats only when the target Bot has not selected tiered approvals, and always uses reduced read-only tools. Even under an explicit Off policy, external or unknown AI Twin turns remain hard read-only. External or unverified chats never enter the tiered flow.

## Compatibility and live reload

- While `personalSubstitute.enabled !== true`, legacy per-Bot `substituteMode.replyAsOwner` retains its previous behavior for installations that have not migrated.
- With a valid active global target, that Bot uses the global policy. Other Bots lose only owner-identity delivery; Bot-identity substitute replies remain.
- Existing global-config snapshots and BotRegistry hot reload apply changes without a restart. If a frozen owner turn no longer satisfies the global target, delivery fails closed rather than silently changing identity.
- Historical `nativeP2pEnabled`, split prefixes, and reaction settings remain readable and writable. Platform mode uses only `enabled` and `enableDm` to activate native intake, so a historical `nativeP2pEnabled: false` no longer hides a second required switch. Plugin mode retains that field as an explicit switch; omission preserves plugin bridging. Each native turn freezes its intake source separately from its final owner-delivery channel, so later configuration or group-transport changes cannot change its identity or destination.

## Public conversation context for the target bot (optional)

Set `BOTMUX_PUBLIC_CONVERSATION=1` in the target bot's environment and restart. Remove it and restart to disable. This is off by default. It applies to Codex App in internal Feishu groups with platform delivery enabled. Existing group context policies take precedence.

Both entry points use the direct quote, original question, up to 30 recent topic messages, and up to 20 main timeline messages before the question. Text may be shortened. Up to three historical images (5 MiB each) are downloaded with bot permissions and attached to the model input. The current request can proceed if history is unavailable.

Recalled messages, restricted messages, and other topics are excluded. Execution sessions, tool access, and identities remain separate. The bot and substitute do not exchange private prompts, profiles, or tool traces.

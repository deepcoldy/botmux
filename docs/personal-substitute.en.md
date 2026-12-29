# Personal substitute (reply as the owner)

Personal substitute makes owner-identity replies a machine-wide capability: **at most one target Bot per machine**. The feature is off by default. Without a `personalSubstitute` block, existing Bot triggers, tools and reply identities are unchanged.

## Setup

Open Dashboard **Global Settings → AI Twin**, select the target Bot and delivery method, then configure the triggers. For plugin delivery, check that an `im-user-bridge` is ready, authenticated and allowed to send. You can save a disabled draft while setting up delivery.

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

`personalSubstitute.tieredAccessEnabled` defaults to `false`. Omitting it preserves existing sessions and the `readOnlyTools` preference. Enable **Separate owner and guest access** in AI Twin to let colleagues run ordinary queries and ask you to approve sensitive actions.

1. Choose a standalone local CLI, an explicit model and a trusted working directory. Bind exactly one human owner with an `openId` issued by the selected Bot's app. Display names, forwarded messages, quotes and message text cannot prove identity.
2. For `transport: "platform"`, supply the same owner's `unionId`. This group-only transport requires a bound platform that supports sending as the owner and valid authorization from that owner. The Dashboard checks readiness when saving. Tiered delivery checks identity and authorization again before sending and stops if verification fails.
3. Open **View guest access by agent** and review the selected CLI's limits. The Dashboard asks for confirmation when enabling tiered access, switching the active Bot under this policy or restoring broader tool access. Cancel to discard the save. Turning off tiered access restores your previous read-only preference.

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
- `enableDm`: direct messages; default `false`. When off, the Bot keeps its existing DM behavior. Personal DM turns require this explicit opt-in.
- `chatScope`: `all` (default), `allowlist`, or `blocklist`.
- `chats`: IDs used by `allowlist`.
- `excludedChats`: hard deny-list. It always wins over the allowlist and cannot be overridden by `/substitute on`, a custom resume command, or duty mode.
- `topicGroups`: include topic groups; default `true`.
- `topicActiveSessionTrigger`: allow personal triggers in an active topic session; default `true`.
- `replyMode`: `thread` (default) or `quote`.
- `disableControlCard`: suppress the existing substitute control card.

## Native private-Bot DMs (optional)

Native DM delivery is independent from the existing plugin/platform group transport and is off by default. Polling starts only when all of these conditions hold:

- The global policy is enabled for this `targetBotAppId`, `enableDm !== false`, and `nativeP2pEnabled=true` is explicit.
- Exactly one human owner has a valid `openId` issued by the target app. Multiple or incompletely identified owners fail closed.
- That owner explicitly grants all on-demand scopes through **AI Twin → Direct-message rules → Authorize incrementally**: `im:chat:read`, `im:message.p2p_msg:get_as_user`, `im:message.send_as_user`, and `im:message.reactions:write_only`. The Dashboard shows each scope. This host-admin-only entry does not change the default `/login` scope bundle.

The local daemon then calls Feishu OpenAPI directly with that owner's `user_access_token` on the private Bot. Neither a central platform nor a bridge plugin reads the DMs. Direct and hosted Bots share the same local token management. Tokens never enter polling state, logs, or Dashboard responses.

```json
{
  "personalSubstitute": {
    "enabled": true,
    "targetBotAppId": "cli_target",
    "targets": [{ "openId": "ou_owner" }],
    "enableGroup": true,
    "enableDm": true,
    "nativeP2pEnabled": true,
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
- First activation persists the current watermark without replaying DM history. A newly discovered existing DM also starts at the current round. An ordinary daemon restart resumes the durable watermark. Disabling and later re-enabling native DM creates a fresh no-history generation. `nativeP2pEpoch` is server-managed and increases monotonically on activation, Bot changes, and owner changes; browsers cannot rewind it. A configuration read error stops polling without deleting cursors as if the feature were explicitly disabled. The `0600` state file contains only Bot, owner, chat, message IDs, and timestamps—not message bodies or tokens.
- Messages receive a durable pending marker before daemon ingress. Native Session/FIFO/opening admission is recorded in `native_p2p_admissions` in the same SQLite transaction as the Session write. If admission committed but the cursor did not, recovery heals only the cursor instead of executing the prompt again. Native live-worker turns are serial: the frozen input first enters durable `queuedActivationTail` with its admission in the same transaction, then promotes to the worker. If the worker exits before IPC or its queue commit, or cleanup fails after admission, the cursor can settle from the durable admission while the existing FIFO owns recovery. Conclusive policy refusals settle normally as non-executions. Redelivery is allowed only when no admission is recorded; lookup failures fail closed.
- Only `text` / `post` text turns execute today. Images, files, media, and messages containing those attachments settle explicitly as unsupported instead of creating an empty prompt. Attachments still pass through echo suppression, owner-presence, pause, and sender-policy observation, so an owner's attachment opens the same presence window as owner text. The same native-owned Bot WebSocket DM candidates yield the ordinary Bot route so one request cannot execute twice. When a prefix is required, a direct Bot DM without that personal prefix keeps its ordinary route.
- Settled IDs deduplicate the second-precision overlap page and work with the existing `PersonalSubstituteMessageDedupLedger` across ingress paths. Active-overlap evidence is never capacity-evicted. Both message and discovery chains persist their continuation token, and a message page chain freezes its original `start_time`. More than two pages in one second or more than 200 chats therefore continue on later rounds instead of repeatedly restarting at the same page. If the provider rejects a continuation or returns an unusable continuation response, only that continuation is discarded and the query restarts from the existing watermark; settled IDs and pending markers are preserved.
- Active periods use shorter intervals and quiet periods progressively lengthen them (1–15 seconds by default). HTTP 429, 5xx, and network failures use bounded exponential backoff with jitter (60-second default cap). Each serial round is capped at 2 discovery pages, 16 DMs, and 2 message pages per DM. Ordinary 4xx or ingress failures are isolated and backed off per chat instead of blocking healthy chats. Global rate limiting, revocation, configuration errors, and stop still abort the current round. Stop/disable aborts timers and in-flight requests.
- Missing scopes stop before token resolution or OpenAPI access. Provider rejection or revocation stops provider polling until the local grant changes. There is no silent retry storm and no fallback to a Bot or another user identity.
- Existing owner-presence pause, manual pause, read-only/tiered access, and isolated session lanes still apply. Owner-send echoes are suppressed before triggering; speech written personally by the owner still starts the configured presence window.
- No Bot streaming, progress, or substitute control card is sent. With `nativeP2pReactionReceipts !== false`, processing adds `nativeP2pReactionEmoji` (default `Get`) as the owner and completion removes only that marker. Reaction failures are logged without blocking the answer. The final answer is a signed quote-block `post` reply sent as the owner, with durable echo evidence. Oversized posts use the existing text fallback instead of turning into an unsupported `reply.md` attachment on this native path.

These browser captures use entirely fictional Bot, identity, and authorization data. They cover light/dark themes, desktop/narrow layouts, and ready/missing scope states:

| Light | Dark |
| --- | --- |
| ![Native DM ready (light)](./images/personal-substitute-native-p2p-ready-light.png) | ![Native DM ready (dark)](./images/personal-substitute-native-p2p-ready-dark.png) |
| ![Native DM authorization required (narrow, light)](./images/personal-substitute-native-p2p-unauthorized-light.png) | ![Native DM authorization required (narrow, dark)](./images/personal-substitute-native-p2p-unauthorized-dark.png) |

## Trigger rules

A group trigger requires both an explicit owner mention and a prefix by default:

```text
@Owner /ai How should we answer this?
```

The model receives `How should we answer this?` without `/ai`. A prefix must be a complete leading token: `/ai` matches neither `/aix` nor `/ai-pause`. Prefix removal affects only model input; `/ai /stop` cannot become a management command.

- `requireMention`: require an owner mention in groups; default `true`. Set false to allow prefix-only routing.
- `triggerPrefixes`: default `['/ai', '!ai']`; Dashboard accepts comma- or whitespace-separated values. Built-in management commands, `/substitute`, and pause/resume commands are reserved. An explicitly saved empty array `[]` means **no trigger prefix is required**: `groupRequirePrefix` / `dmRequirePrefix` are then inactive (their preferences are retained and take effect again once prefixes are added), while the group `requireMention`, allow/block lists, sender filters, keywords, and owner-presence pause still apply. Omitting the field keeps the default prefixes.
- `groupTriggerPrefixes` / `dmTriggerPrefixes`: independent group and DM overrides. An explicit `[]` relaxes only that scene. Legacy configurations without either split field fall back per scene to `triggerPrefixes`, preserving behavior.
- `groupRequirePrefix`: require a prefix in groups; default `true`.
- `dmRequirePrefix`: require a prefix in DMs; default `true`.
- `keywords`: optional case-insensitive substring filter with the same semantics as legacy substitute keywords.
- `ownerCommandChats` defaults to empty. For read-only or tiered platform replies with a single owner identified by app-scoped open ID, the owner can prefix any request with `!`, `！`, `!!` or `！！` (mixed widths and spaces between bangs are allowed) in listed groups without a self-mention or waiting for the presence timer. Manual pause, group scope and other senders’ existing rules still apply.
- `trustedSenderOpenIds`: these senders may omit the prefix, but still need a mention when `requireMention=true`. This never bypasses authorization, read-only policy, deny-lists or external-chat boundaries.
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

- Duty mode can independently relax the group-mention prefix and DM prefix requirements. `until` is epoch milliseconds; the next message at or after that instant uses ordinary gates again, with no restart.
- `ownerPresencePauseMinutes=0` (the default) disables presence silence. A positive value silences that chat for the configured number of minutes after the owner speaks. Original event timestamps are used, so replaying history cannot create a new silence window.
- `explicitPrefixBypassesPresencePause=true` (default) lets another person explicitly trigger during the window (mention + prefix in groups). It never bypasses manual pause, deny-lists, authorization or external-chat policy.
- Pause/resume commands are optional and exact-match. They require both the configured owner identity and existing operate permission. Manual pause is persisted per Bot + chat and cannot be bypassed by an explicit prefix. Resume does not erase owner-presence history or other rules.

The effective precedence is: **deny-list/authorization/safety → manual pause → owner presence (with the optional explicit-trigger bypass) → duty/trusted-sender prefix relaxation → ordinary mention, prefix and keyword gates**.

## Custom prompt, signature and read-only safety

- `customPrompt`: injected only into a personal-substitute trigger turn, for persona, tone, answering principles and refusal boundaries; maximum 4000 characters. Newlines and tabs are allowed for formatting; other control characters are rejected. Dashboard **Customization → Personal substitute trigger turn** renders the saved prompt through the production prompt builder.
- `ownerSendSignature`: optional owner-reply suffix; blank inherits the steward signature. The existing idempotent append layer is used, and the signature is frozen per exact turn. A signed owner-bridge answer neither re-triggers the substitute nor counts as active owner speech. Successfully delivered bridge message IDs are also retained as bounded persistent evidence, so a later signature change cannot make an old answer trigger again. If that separate evidence write fails, the process keeps an in-memory fence and can also recover the ID read-only from the output-delivery-journal's delivered receipt without resending.
- `readOnlyTools`: default `true` for the global personal substitute. It reuses the hard read-only constraints, session-frozen admission and output-delivery-journal idempotency. See [Owner-identity replies and read-only tools](./substitute-owner-read-only.en.md) for supported launch combinations. Existing ordinary sessions are never retroactively converted into personal-substitute sessions.

## External chats

- `allowExternal=false` (default): external chats, external contacts, and chats that cannot prove `external === false` stay silent.
- `allowExternal=true` permits external chats with reduced read-only tools only when tiered access is off. With tiered access enabled, external or unverified chats cannot enter the tiered flow.

## Compatibility and live reload

- While `personalSubstitute.enabled !== true`, legacy per-Bot `substituteMode.replyAsOwner` retains its previous behavior for installations that have not migrated.
- With a valid active global target, that Bot uses the global policy. Other Bots lose only owner-identity delivery; Bot-identity substitute replies remain.
- Existing global-config snapshots and BotRegistry hot reload apply changes without a restart. If a frozen owner turn no longer satisfies the global target, delivery fails closed rather than silently changing identity.
- `nativeP2pEnabled`, split prefixes, and reaction settings are all optional. Omitting them starts no native polling and preserves existing `plugin` / `platform`, group, and legacy DM behavior. A native turn frozen for `private-bot` delivery never changes identity or destination when the group transport changes.

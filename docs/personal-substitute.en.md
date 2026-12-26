# Personal substitute (reply as the owner)

Personal substitute makes owner-identity replies a machine-wide capability: **at most one target Bot per machine**. The feature is off by default. Without a `personalSubstitute` block, existing Bot triggers, tools and reply identities are unchanged.

## Setup

Open Dashboard **Global Settings → Personal substitute**, select the target Bot, and check that an `im-user-bridge` is ready, authenticated and allowed to send. The status is visible before enabling; an unavailable bridge does not prevent saving a disabled draft.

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

## Trigger rules

A group trigger requires both an explicit owner mention and a prefix by default:

```text
@Owner /ai How should we answer this?
```

The model receives `How should we answer this?` without `/ai`. A prefix must be a complete leading token: `/ai` matches neither `/aix` nor `/ai-pause`. Prefix removal affects only model input; `/ai /stop` cannot become a management command.

- `requireMention`: require an owner mention in groups; default `true`. Set false to allow prefix-only routing.
- `triggerPrefixes`: default `['/ai', '!ai']`; Dashboard accepts comma- or whitespace-separated values. Built-in management commands, `/substitute`, and pause/resume commands are reserved. An explicitly saved empty array `[]` means **no trigger prefix is required**: `groupRequirePrefix` / `dmRequirePrefix` are then inactive (their preferences are retained and take effect again once prefixes are added), while the group `requireMention`, allow/block lists, sender filters, keywords, and owner-presence pause still apply. Omitting the field keeps the default prefixes.
- `groupRequirePrefix`: require a prefix in groups; default `true`.
- `dmRequirePrefix`: require a prefix in DMs; default `true`.
- `keywords`: optional case-insensitive substring filter with the same semantics as legacy substitute keywords.
- `ownerCommandChats` defaults to empty. For read-only platform replies with a single owner identified by app-scoped open ID, the owner can prefix any request with `!`, `！`, `!!` or `！！` (mixed widths and spaces between bangs are allowed) in listed groups without a self-mention or waiting for the presence timer. Manual pause, group scope and other senders’ existing rules still apply.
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
- `allowExternal=true`: explicitly permits external chats, but external/unknown evidence still forces the existing fail-closed read-only downgrade. Cross-chat Lark private-message, internal-document and contact-read tools are removed. Disabling the internal read-only preset does not unlock these tools externally.

## Compatibility and live reload

- While `personalSubstitute.enabled !== true`, legacy per-Bot `substituteMode.replyAsOwner` retains its previous behavior for installations that have not migrated.
- With a valid active global target, that Bot uses the global policy. Other Bots lose only owner-identity delivery; Bot-identity substitute replies remain.
- Existing global-config snapshots and BotRegistry hot reload apply changes without a restart. If a frozen owner turn no longer satisfies the global target, delivery fails closed rather than silently changing identity.

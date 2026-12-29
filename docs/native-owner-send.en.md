# Native Feishu Send as User (`im:message.send_as_user`)

Botmux can natively probe whether a Feishu/Lark Bot supports `im:message.send_as_user` directly against Feishu OpenAPI — without Persona, OpenLark/olk, LarkX, `imUserBridge` plugins, or enabling Personal Substitute / DM polling — and let the authorized host owner turn a visible AI reply in Session History into an editable draft with explicit preview and confirmation.

## Read-Only Capability Probing

In **Dashboard → Bot Settings → Security → Send as me (Native)**, Botmux evaluates capability per **App × Tenant brand (Feishu / Lark) × Primary owner** without side effects:

1. **App support**: Queries `GET /open-apis/application/v6/applications/:app_id` (falling back to `application/v6/scopes` and `app_versions`) to check whether the user-level `im:message.send_as_user` scope is active.
   - If the app lacks `application:application:self_manage` or the API omits `token_types`, status is reported as **Unconfirmed**, never guessed as ready.
   - If the scope is waiting for app version approval, status is shown as **In review** with a direct link to the Feishu/Lark developer console.
2. **Owner authorization**: Inspects the primary owner's local OAuth record for `im:message.send_as_user` and verifies token liveness and owner identity via read-only `GET /open-apis/authen/v1/user_info`.
   - Token presence or scope declarations alone never mark the Bot ready when the scope is missing, expired, revoked, or belongs to a different user.
   - Probing never sends messages, creates chats, applies scopes, or polls aggressively in the background. You can click **Recheck** manually, and focus-return refresh runs only after you click **Authorize scope**.
3. **Platform channel (optional)**: If the Bot is also bound to the platform channel, its status is shown alongside direct OpenAPI. Private Bots work end-to-end without the platform channel.

## Per-Bot Toggle Scope & Default Behavior (`nativeOwnerSendEnabled`)

Each Feishu/Lark Bot has an independent tri-state setting `nativeOwnerSendEnabled` in `~/.botmux/bots.json` (unset by default):

| Value | New Session History Native Owner-Send | Previously Configured Steward / AI Twin Native `send_as_user` | Ordinary Bot Replies / `imUserBridge` Plugins / Other Bots |
| --- | --- | --- | --- |
| **Unset (default)** | **Disabled** (never auto-enables when OAuth is granted) | Preserves existing explicitly configured flows without expanding access | Unaffected |
| **`true` (enabled)** | **Allowed** (still requires explicit preview & confirmation each time) | Allowed | Unaffected |
| **`false` (explicitly disabled)** | **Blocked** (enforced server-side) | **All blocked** (private-Bot direct send, platform send, Steward `send-as-owner` / `board guide`, AI Twin `platform` and native P2P paths) | Unaffected |

- Enforcement happens on the server across every native `send_as_user` path for that Bot, not only in the UI.
- Authorization requests only `im:message.send_as_user` on demand and never enables private-message read scopes.

## How to Use (Plugin-Free Session History)

1. Open **Bot Settings → Security → Send as me (Native)** and verify that the app has the user-level `im:message.send_as_user` scope enabled.
2. If owner authorization is needed, click **Authorize scope**, finish Feishu OAuth as yourself, and return to the tab.
3. Turn on **Allow sending as me** for this Bot.
4. Open **Session History** for a Feishu group session and click **Use as draft** beneath a visible AI final reply (no `imUserBridge` plugin required):
   - Only visible reply prose is extracted; thinking blocks, tool logs, collapsible panels, footer metadata, system notices, and recalled messages are excluded. Internal context and DMs are never sent automatically.
   - **Reply in origin topic**: Sends as you into the session's original Feishu thread.
   - **Dispatch to a group Bot**: Available only in **regular groups**. The dropdown lists only other Bots verified by paginated Feishu group-member lookup, sends as a top-level message with an explicit `@TargetBot` mention, and displays the original topic reference in the preview.
5. Click **Preview send** to inspect sender identity, channel, target group/location, explicit mentions, and full body. Nothing is sent until you click **Confirm & send**.
6. Whenever the switch is off, authorization is missing, or the chat type does not support a mode, the draft remains editable and copyable with zero outbound requests.
7. After sending, the panel separates Feishu acceptance (`message_id`) from same-machine target-Bot ACK (`consumed`, `buffered`, `rejected`/`ignored`, `unconfirmed`, or `no_local_daemon`), never treating a Feishu message ID as target-Bot acceptance.

## Security & Anti-Loop Guards

- **Host-admin & CSRF enforcement**: Only the local host administrator can probe, toggle, preview, or confirm. Group members, guests, H5/read-only viewers, co-managers, other Bots, and AI output cannot trigger owner-sends or flip the switch.
- **Server-authoritative targets**: Chat ID, origin thread root, owner identity, and target Bot membership come exclusively from server state and Feishu APIs; client override fields are rejected.
- **Bound two-step confirmation & live re-check**: Confirmation binds `confirmationToken + clientRequestId + payloadDigest`, and re-verifies the switch, owner identity, and live authorization immediately before calling Feishu.
- **Anti-replay, double-click & uncertain-send deduplication**: Concurrent double-clicks are rejected, completed tickets return idempotent results without re-posting, and network timeouts retain the same request key (50-byte Feishu `uuid`) for safe retry.
- **Anti-echo & bot-round protection**: Self-echoes on the originating Bot are suppressed, and structural provenance (never signature text alone) prevents `send_as_user` messages from resetting `botRoundGuard` on receiving Bots.

## Known Limitations

- Feishu Bot mentions require top-level messages (not inside threads), so Bot dispatch is limited to regular groups as top-level messages; topic groups and DMs/session groups fall back to supported modes or draft copying.
- Feishu `/members/bots` returns only app-scoped `open_id` values and display names without a cross-app Bot ID; when the platform channel belongs to a different Feishu app from the Bot, the server conservatively blocks cross-app platform `@Bot` dispatch (never stripping mentions or rerouting). Authorize `im:message.send_as_user` on the private Bot for direct dispatch, or use Reply in origin topic / Copy draft; same-app exact-ID platform dispatch and private-Bot direct dispatch remain fully supported.
- Without `application:application:self_manage`, Feishu provides no read-only endpoint to inspect app-level scopes; the probe reports **Unconfirmed** until verified in the developer console or via live owner OAuth.
- Same-machine ACK is only available when the target Bot runs on the same Botmux host; remote Bots only report Feishu acceptance.

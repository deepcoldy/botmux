# Legacy owner-identity replies and read-only compatibility

Both features are opt-in. With no configuration change, triggering, tools and reply identity remain unchanged.

> For new setups, use Dashboard **Global Settings → AI Twin**. Its machine-wide single-Bot authority provides cross-Bot exclusion, trigger/duty/presence rules and custom prompts. See [Personal substitute](./personal-substitute.en.md). The per-Bot `replyAsOwner` shape below remains for legacy configurations that have not migrated. For a shared team Bot or a platform without `send_as_user`, use the Bot's **Bot settings → Group auto-reply (as Bot)** instead; it needs no owner-identity send permission.

For strict read-only access, select **Read-only tools** under the target Bot's **Bot settings → Permissions & security → Visitor tool permissions**, not Tiered approvals. Optional [separate owner and guest access](./personal-substitute.en.md#separate-owner-and-guest-access) allows native tools and runs approved actions in a separate task. Coverage depends on the CLI, and remote operations that skip callbacks can run before approval. Legacy global `readOnlyTools` / `tieredAccessEnabled` apply only while the Bot's `guestToolPolicy` is absent; after explicit migration the retained legacy fields do not override the Bot policy. The hard restrictions below apply to read-only mode.

## Configuration

Dashboard **Bot settings → Group auto-reply (as Bot)** shows legacy `replyAsOwner: true` only as a read-only migration notice. It no longer provides an owner-reply switch, legacy bridge probe, owner-signature editor, or legacy `readOnlyTools` editor. Follow the migration link to clean up through the global single-Bot entry. Normal group auto-reply saves preserve these legacy fields rather than silently migrating them. The HTTP save route ignores stale legacy values from an old browser, while the store retains the latest on-disk values inside its file lock, so an old page cannot restore a field removed by migration. The legacy `bots.json` shape remains:

```json
{
  "substituteMode": {
    "enabled": true,
    "targets": [{ "openId": "ou_owner" }],
    "replyAsOwner": true,
    "ownerSendSignature": "— authorized owner reply",
    "readOnlyTools": true,
    "replyMode": "thread"
  }
}
```

- `replyAsOwner` sends the final answer as the authenticated owner through any enabled, ready and authenticated `im-user-bridge` plugin. Discovery is capability-based; no plugin ID is hard-coded. `replyMode: thread | quote` and `disclosure` retain their meanings.
- `ownerSendSignature` is optional and limited to 500 characters. Empty inherits `steward.ownerSendSignature`; a non-empty value is the substitute-specific signature. A matching trailing signature is never duplicated.
- `readOnlyTools` is one hard-enforced policy, not prompt-only guidance. For new configuration, use the target Bot's **Permissions & security → Visitor tool permissions**; group auto-reply provides only a link to that section.

A missing/unauthenticated bridge or send failure never falls back to a Bot message pretending to be the owner. Botmux logs the failure, uses the existing retry/undelivered-reply retention flow, and posts an explicit auxiliary Bot notice. Oversized MiniMax/AtomCode/Qoder answers reuse the sanitized `reply.md` bytes as an owner-bridge attachment instead of dropping the file fallback.

Owner identity and reply style are frozen per turn. Configuration changes affect new triggers only; disabling owner delivery before an already-frozen turn sends produces an explicit failure, not a Bot-identity switch. Missing/pruned policy evidence in a dedicated owner session also fails closed. Existing non-owner sessions cannot be upgraded retroactively; start a new substitute topic/session.

## Read-only boundary

Restricted substitute sessions freeze transcript final delivery: once Bash is denied, the model cannot be asked to run `botmux send`.

Allowed: administrator-approved reads in `bytedcliBroker.hostReadOnlyMcpTools`, `WebSearch`/`WebFetch`, and `Read`/`Grep`/`Glob` inside the existing sandbox. File writes, Bash/shell, write execution and unapproved MCP servers are denied.

Claude Code uses `--disallowed-tools` plus strict MCP configuration containing only the Botmux gateway. The standard Codex CLI remains unsupported because its execution tools cannot be reliably disabled.

**Codex App** requires read-only mode for personal replies. It uses ephemeral `isolatedDynamicTools` threads (verified with Codex 0.180.0). Answers use only supplied conversation and attachments, without built-in tools, MCP, browser tools or inherited project instructions. The read-only tool list above applies only to Claude Code. Each new regular group question gets its own topic. Restarting creates a fresh ephemeral thread without history. Startup fails if the server does not explicitly confirm isolation, ephemeral storage and a read-only sandbox without network access.

Each restricted session uses process-level `--settings` containing only audited Botmux hooks. An empty `--setting-sources` list excludes user/project/local hooks. The worker merges provider env into the child environment instead of argv or extra settings files. RPC viewers, remote backends, wrappers/profiles, scratch and other runtimes that cannot prove enforcement are rejected rather than silently running with full permissions.

An existing unrestricted session cannot be retroactively labelled read-only: its CLI argv and MCP snapshot already exist. The turn is rejected explicitly; start a new substitute topic/session. In regular groups, the existing `substituteTopicSessions` option can provide a separate session for each substitute question.

## External-chat leak protection

The read-only turn reads `external` through `im.chat.get`, with a bounded in-memory TTL cache:

- `external === false`: the full read-only policy above;
- external chat/contact, lookup failure or unknown fields: treat as external and remove Lark bridge / `open_lark_*` cross-session tools, including private-message, internal-document and contact reads. The current inbound message remains in context; read-only web and file reads remain.

A failed refresh never reuses expired internal proof. If an internal-snapshot session later becomes external/unknown, the turn is rejected instead of using its broader stale snapshot. An external/unknown session may continue with its smaller grant set.

Ordinary turns in the same internal session are checked too, and worker dequeue revalidates after long queue waits. Cold start, refork and recovery re-prove trust before generating the MCP manifest: external/unknown results downgrade that launch to the cropped snapshot before the gateway starts, never reusing persisted internal proof.

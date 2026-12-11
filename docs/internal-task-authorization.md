# Original-user authorization continuation and platform scope contract

The internal child reports an authentication/confirmation checkpoint, not a failed
business result. A live waiting CLI uses host-only status polling. If its native
turn has already ended, the host may resume the same native session with a stable
checkpoint-derived turn only after the existing provider proves readiness. A
persistent pre-IPC claim prevents replay after ambiguous submission. Missing
native context, replacement execution, cancelled task, or revoked original-user
proof requires recovery; none permits owner/default-account fallback.

For a resumed parent whose ordinary `triggerUserAuth.enabled` is false, auth
request/check uses an execution-local projection of the **original** application's
policy and exact original actor. This does not change disk/runtime bot config or
ordinary non-internal owner/speaker rules. Children do not send authorization
cards as their own app: they register a checkpoint for the parent to handle using
the existing user-facing authorization process.

### Optional metadata on the existing platform credential-grant response

The existing authenticated `POST /v1/machine/credential-grant` Lark response may
include an additive top-level field:

```json
{"ok":true,"tool":"lark-cli","unionId":"on_example","expiresAt":1893456000000,"grantedScopes":["docx:document:read"],"variables":{"LARKSUITE_CLI_APP_ID":"cli_platform","LARKSUITE_CLI_USER_ACCESS_TOKEN":"<provider-managed>"}}
```

- `grantedScopes` is the **actual scopes of the very token returned by that same
  response**, as verified by the platform's OAuth provider; it is not the
  requested scopes, configured app scopes, or an agent assertion.
- Omitted means **unknown**, not ready. An empty array proves no granted scope.
  Malformed metadata rejects the grant. Existing responses without this optional
  field remain compatible; the daemon must not infer scope readiness from token
  existence. Scope implication uses the existing Lark scope matcher.
- Identity, app request binding, token expiry, live executor, and revocation are
  still checked. Metadata is not published into CLI environment variables and
  is not passed to a remote child as original-user authorization.
- The internal host readiness scan already uses the existing grant provider, so
  an upgraded platform that returns this metadata can release the checkpoint
  without a new endpoint, another authorization card, or a model polling loop.
  The BotMux parser/consumer implementation **does not establish that the
  deployed platform already returns this field**; provider integration and real
  OAuth-scope verification remain deployment acceptance work.
- Local application OAuth already has scope metadata and continues through
  `checkUserTokenScopes`. An actual `ready` response from the existing platform
  authorization-request flow can also provide a short-lived exact-scope receipt,
  fenced to original user/application, machine binding, authorization epochs and
  checkpoint execution. `sent` is not such a receipt; the host never repeatedly
  posts the card-sending endpoint merely to poll completion.

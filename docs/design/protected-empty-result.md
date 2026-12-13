# Protected empty-result acknowledgements

An installed local plugin can attest that an explicitly requested conditional
query succeeded with no rows. This is a no-delivery outcome, not a failed query
or a provider delivery. Conditions stay in the data service SQL; the generic
host does not interpret business predicates or inspect result rows.

For a protected call with `skip_if_empty: true`, accept the private
`_meta.botmuxHostNoDelivery` object only when it contains exactly
`schemaVersion: 1`, `readPolicy: receipt-only`, and `reason: empty_result`,
without an error flag or a simultaneous delivery envelope. Recheck the same
trusted authority before acknowledging. Replace all returned content with the
fixed receipt `{status: empty_result, delivered: false}`. Do not hand off a
provider send, materialize an artifact, or forward source metadata or text.
The existing per-call status can report `empty_result`; it is not persisted as
successful provider delivery. Existing silent-task completion semantics apply.

This is a common protected MCP gateway path, independent of plugin, CLI,
backend, platform, or scheduled/immediate invocation. It adds no caller identity
source, configuration, scheduler rule, business schema, or new error/rejection
path. Missing opt-in and failed or malformed claims keep the existing fallback.
Deploy host support before producers start emitting the marker. An older host
cannot acknowledge this optional protocol and will retain its existing failure
handling. Real IM acceptance remains separate from gateway/component tests.

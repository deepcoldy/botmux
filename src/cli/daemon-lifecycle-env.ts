import { parse } from 'dotenv';

// Settings pinned into the environment used to launch the fleet supervisor.
// A detached sender resolves the persisted file before launch and carries the
// allowlisted snapshot in ordinary lifecycle keys, which both old and new
// receivers understand. A new receiver authenticates that fallback by binding
// the restart lease, then re-reads the file so loaded/missing remains current.
//
// This resolved block is SHARED: the same values land in the env of the
// supervisor, dashboard, and every bot daemon. Only non-secret settings belong
// here.
//
// The Dashboard Feishu H5 login family (BOTMUX_DASHBOARD_FEISHU_H5_*, incl. the
// APP_SECRET credential) is DELIBERATELY absent: the dashboard receives it via
// its own entry point — index-dashboard.ts dotenv-loads ~/.botmux/.env, exactly
// like the bot daemons' index-daemon.ts — so the secret never enters the shared
// fleet env. Do not re-add those keys;
// test/daemon-lifecycle-env.test.ts pins the exclusion, and utils/child-env.ts
// (stripDashboardH5Env / redactChildEnv) keeps the family out of the daemon
// process and every CLI child.
export const DAEMON_ENV_KEYS = [
  'BOTMUX_TOPIC_SEARCH',
  'WEB_HOST',
  'WEB_EXTERNAL_HOST',
  'WEB_EXTERNAL_PORT',
  'BOTMUX_WEB_PROXY_BASE_PORT',
  // Per-session terminal listener. Keep both names in the lifecycle snapshot:
  // the canonical key takes precedence, while BOTMUX_WORKER_HOST remains a
  // supported legacy alias. Both must be cleared on restart so a stale
  // canonical value cannot shadow a freshly persisted alias.
  'BOTMUX_WORKER_HTTP_HOST',
  'BOTMUX_WORKER_HOST',
  'BOTMUX_DASHBOARD_EXTERNAL_HOST',
  'BOTMUX_DASHBOARD_HOST',
  'BOTMUX_DASHBOARD_PORT',
  // Provider-neutral address published for cross-instance terminal routing.
  // Platform-specific discovery belongs in the deployment layer.
  'BOTMUX_TERMINAL_ROUTE_HOST',
  'BOTMUX_TERMINAL_ROUTE_PORT',
  'BOTMUX_DSH_WEB_URL',
  'BOTMUX_DSH_WEB_API_URL',
  'BOTMUX_DSH_WEB_TOKEN_FILE',
  'BOTMUX_DAEMON_IPC_BASE_PORT',
  // Optional loopback port range for hosted lark-cli's per-invocation proxy.
  // Non-secret and consumed in the session runner, so it must survive both the
  // fleet lifecycle snapshot and the worker/pane transport. In particular, a
  // session-origin restart must re-read an edited ~/.botmux/.env value and must
  // clear a removed one rather than retaining the old daemon's port range.
  'BOTMUX_LARK_TOOL_PROXY_PORTS',
  'BOTMUX_DASHBOARD_PUBLIC_READONLY',
  // Closed local companion control surface. The values are lifecycle settings:
  // start/restart flags override them in inherited env; ~/.botmux/.env keeps
  // them across boot-time starts. Session CLI boundaries redact both keys.
  'BOTMUX_COMPANION_SECRET_FILE',
  'BOTMUX_COMPANION_BOT_APP_ID',
  // Self-hosted reverse-proxy base for terminal/dashboard links
  // (publicReverseProxyBaseUrl). Left out of this list it only survived as
  // long as every restart came from a shell that exported it — one restart
  // from a bot session (whose pane wrapper unsets BOTMUX_*) silently demoted
  // all web-terminal links back to raw ip:port.
  'BOTMUX_PUBLIC_URL',
  // Host-scoped Go build fanout policy. This is intentionally an ordinary,
  // non-secret environment value: the daemon inherits it, worker/session
  // children retain it, and individual Go commands may still override -p.
  'GOFLAGS',
  // Dashboard-editable, non-secret connection settings must refresh on restart.
  'ONCALL_GROUP_ENDPOINT',
  'ONCALL_EMAIL_DOMAIN',
  // Dashboard-only, non-secret settings: the control-audit destination
  // (dashboard/control-audit.ts defaultControlAuditPath) and the terminal
  // takeover lease TTL (dashboard/terminal-control.ts terminalControlTtlFromEnv).
  // Documented in .env.example, but without a resolved value an operator pointing
  // the audit log at /var/lib/botmux kept writing to ~/.botmux/audit instead
  // ("configured but never took effect"). Resolved values also outrank the
  // dashboard's own dotenv load (dotenv never overrides existing vars), which
  // keeps them on the deterministic resolveDaemonEnv snapshot semantics.
  'BOTMUX_DASHBOARD_CONTROL_AUDIT_PATH',
  'BOTMUX_DASHBOARD_TERMINAL_CONTROL_TTL_MS',
  // Machine-wide rollout switch and emergency brake for automatic task continuation. The
  // old read-only key remains a compatibility alias during rollout.
  'BOTMUX_TASK_CONTINUATION_ENABLED',
  'BOTMUX_READONLY_CONTINUATION_ENABLED',
  // Session wrappers may scrub this non-secret rollout switch from inherited
  // env; managed restart must re-read it from the authoritative file.
  'BOTMUX_FINAL_OUTPUT_HANDOFF',
  // Provider-neutral durable coordination bootstrap. Secrets remain in
  // provider-owned environment/files; the executable path and JSON argv must
  // stay credential-free as required by the public provider contract.
  'BOTMUX_COORDINATION_MODE',
  'BOTMUX_COORDINATION_PROVIDER_BIN',
  'BOTMUX_COORDINATION_PROVIDER_ARGS_JSON',
  'BOTMUX_COORDINATION_PROVIDER_HANDSHAKE_TIMEOUT_MS',
  'BOTMUX_COORDINATION_PROVIDER_REQUEST_TIMEOUT_MS',
  // Provider-neutral durable replica pool controls (non-secret; active only in primary mode).
  'BOTMUX_REPLICA_ID',
  'BOTMUX_REPLICA_POOL_ENABLED',
  'BOTMUX_REPLICA_HEARTBEAT_MS',
  'BOTMUX_REPLICA_TTL_MS',
  'BOTMUX_REPLICA_MAX_SESSIONS',
  'BOTMUX_REPLICA_LOAD_SKEW_THRESHOLD',
  'BOTMUX_REPLICA_NODE_RETENTION_MS',
  'BOTMUX_REPLICA_CONTROL_RETENTION_MS',
  'BOTMUX_REPLICA_GC_INTERVAL_MS',
  'BOTMUX_FORWARD_FOLLOWUP_WAIT_MS',
  // Per-step sender display-name lookup budget. Must ride the file snapshot:
  // unlike a shell start, a restart issued from inside a session (or a
  // detached self-upgrade restart) inherits the old daemon's value through the
  // CLI pane, which unsets neither this key nor its peers, and the daemon's
  // dotenv load never overrides an inherited key. Without this entry a changed
  // value would be ignored on those paths, and deleting the key from
  // ~/.botmux/.env could never restore the default budget.
  'BOTMUX_SENDER_RESOLVE_TIMEOUT_MS',
  // Per `git worktree add` budget (config.ts resolveWorktreeCreateTimeoutMs,
  // default 60s). Same file-authority requirement as the sender timeout: the
  // CLI pane does not scrub this key, so a session-origin (or detached
  // self-upgrade) restart inherits the old daemon's budget and the daemon's
  // dotenv load never overrides it. Without this entry a changed budget is
  // ignored on those restarts and deleting the key can never restore the 60s
  // default.
  'BOTMUX_WORKTREE_CREATE_TIMEOUT_MS',
  // Bot↔Bot mention-loop breaker cap consumed by src/services/bot-loop-breaker.ts
  // (parseBotLoopLimitEnv/resolveBotLoopBreaker; default 100, valid integer 1..10000).
  // Same file-authority requirement as the budgets above: the breaker runs inside
  // the daemon and a restart issued from a session inherits the old daemon's
  // value while the daemon's dotenv load never overrides an inherited key.
  // Without this entry an edited ~/.botmux/.env value is ignored on that restart
  // path and deleting the key can never restore the default cap. The explicit
  // enabled switch lives in config.json / Dashboard, not in this env var.
  'BOTMUX_BOT_LOOP_LIMIT',
  // Extra source addresses accepted by the local-peer ring of the internal
  // HMAC endpoints (utils/loopback-peers.ts): hosts whose kernel reports a
  // same-machine loopback peer as a LAN IP. Consumed by both the daemons
  // (daemon-internal-auth, workflow v3 IPC, migrate-to-chat IPC) and the
  // dashboard process (dashboard.ts verifyHmac), so it rides the shared
  // snapshot like BOTMUX_PUBLIC_URL. Non-secret; the HMAC layer is unaffected.
  'BOTMUX_LOOPBACK_PEERS',
  // Durable config mutations must resolve the same shared files in every
  // daemon and in the dashboard. Without these paths in the fleet snapshot,
  // a restart from a managed session could silently fall back to per-host
  // defaults and make the scope-level CAS coordinate different files.
  'BOTMUX_GLOBAL_CONFIG_FILE',
  'BOTMUX_GROUP_CONTEXT_SETTINGS_FILE',
  // Merlin Devbox auto-export switch (platform/devbox-dashboard-export.ts).
  // The dashboard resolves it (dashboard-url / control-csrf run there), so it
  // has to survive the allowlist copy — same reason BOTMUX_PUBLIC_URL is here.
  // The CLI, which is the side that spawns merlin-cli, has no dotenv step at
  // all and reads the key straight from ~/.botmux/.env instead.
  'BOTMUX_DEVBOX_AUTO_EXPORT',
  // Opt-in preview-card action handler and session-close cleanup hooks
  // (src/features/preview-card/). Both values are absolute, non-secret
  // executable paths consumed inside the bot daemons. Without this entry an
  // edited path in ~/.botmux/.env is ignored by a restart issued from inside a
  // session (the pane wrapper inherits the old env and the dotenv load never
  // overrides inherited keys), and deleting the key cannot restore unset.
  'BOTMUX_PREVIEW_ACTION_HOOK',
  'BOTMUX_ON_SESSION_CLOSE_HOOK',
  // Opt-in runtime launch plugin (core/agent-runtime.ts), an absolute module
  // path. The worker deletes it before spawning the CLI, so a restart issued
  // from a session never inherits it: without this entry such a restart only
  // kept it if the daemon's own dotenv load happened to find it, and a value
  // set only in the starting shell was silently lost, so sessions launched
  // unwrapped. An unset key resolves to '' and runtimePluginSetting() treats
  // blank as off.
  'BOTMUX_RUNTIME_PLUGIN',
  // Integrated hc (herdr-core) provisioning knobs (setup/ensure-hc.ts,
  // setup/hc-prebuilt.ts). BOTMUX_HC_BIN is an exclusive absolute-path override
  // and BOTMUX_HC_OFFLINE forbids runtime download; both are non-secret and
  // consumed by the worker, so an edit in ~/.botmux/.env must survive a
  // session-origin restart and a removed value must be cleared.
  'BOTMUX_HC_BIN',
  'BOTMUX_HC_OFFLINE',
] as const;

export type DaemonEnvKey = (typeof DAEMON_ENV_KEYS)[number];

/**
 * Pin the supervised fleet to one deterministic ~/.botmux/.env snapshot. A restart
 * launched inside a botmux session inherited its values from the old daemon,
 * so only the persisted file is authoritative in that context.
 *
 * Every key resolves to a string, empty when neither source sets it. Each
 * consumer treats the empty string as "unset" and applies its own default
 * (h5-auth's ENABLED/BRAND/TTL/SECURE_COOKIE parsing, control-audit's path
 * fallback, terminal-control's TTL validation), so a blank resolved value is
 * indistinguishable from an absent one — except for the terminal and dashboard
 * bind hosts, whose historical defaults are applied here.
 */
export interface ResolveDaemonEnvOptions {
  /** Fallback bind host for Dashboard when neither env nor `.env` specifies `BOTMUX_DASHBOARD_HOST`. */
  defaultDashboardHost?: string;
}

export function resolveDaemonEnv(
  inheritedEnv: NodeJS.ProcessEnv,
  envFileText?: string,
  refreshPersistedEnv = Boolean(inheritedEnv.BOTMUX_SESSION_ID?.trim()),
  options?: ResolveDaemonEnvOptions,
): Record<DaemonEnvKey, string> {
  const fileEnv = envFileText === undefined ? {} : parse(envFileText);
  const companionKeys = new Set<DaemonEnvKey>([
    'BOTMUX_COMPANION_SECRET_FILE',
    'BOTMUX_COMPANION_BOT_APP_ID',
  ]);
  const resolve = (key: DaemonEnvKey): string => {
    // start/restart flags are authoritative even when invoked from a managed
    // session. Do not let refreshPersistedEnv discard the freshly validated
    // companion binding before the supervisor receives it.
    const value = companionKeys.has(key)
      ? inheritedEnv[key] ?? fileEnv[key]
      : refreshPersistedEnv ? fileEnv[key] : inheritedEnv[key] ?? fileEnv[key];
    return value?.trim() ?? '';
  };

  // Derived from DAEMON_ENV_KEYS rather than hand-listed: the previous literal
  // return object was a second place to forget a key.
  const resolved = Object.fromEntries(
    DAEMON_ENV_KEYS.map(key => [key, resolve(key)]),
  ) as Record<DaemonEnvKey, string>;
  resolved.WEB_HOST ||= '0.0.0.0';

  // Normalize the legacy worker-host alias into the canonical key before this
  // snapshot is inherited by the supervisor and every daemon. Returning an
  // empty canonical key alongside a populated alias would suppress the alias:
  // getConfiguredWorkerHttpHost deliberately gives the canonical name priority.
  // For ordinary shell starts this ordering reproduces dotenv's no-override
  // behavior per key, followed by the worker resolver's canonical-key priority.
  const workerHost = refreshPersistedEnv
    ? fileEnv.BOTMUX_WORKER_HTTP_HOST ?? fileEnv.BOTMUX_WORKER_HOST
    : inheritedEnv.BOTMUX_WORKER_HTTP_HOST
      ?? fileEnv.BOTMUX_WORKER_HTTP_HOST
      ?? inheritedEnv.BOTMUX_WORKER_HOST
      ?? fileEnv.BOTMUX_WORKER_HOST;
  resolved.BOTMUX_WORKER_HTTP_HOST = workerHost?.trim() || '0.0.0.0';
  resolved.BOTMUX_WORKER_HOST = '';
  resolved.BOTMUX_DASHBOARD_HOST ||= options?.defaultDashboardHost?.trim() || '0.0.0.0';
  return resolved;
}

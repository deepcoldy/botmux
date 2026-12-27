// Node built-ins only: this boundary module imports no other repo module.
import { realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, delimiter as pathDelimiter, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';

/**
 * Session-identity markers Claude Code exports into every Bash child it runs
 * (`CLAUDECODE` plus the `CLAUDE_CODE_*`/`CLAUDE_PID` family). Any process
 * started from inside a Claude session inherits them, and outside that session
 * they are always stale. The destructive one is CLAUDE_CODE_CHILD_SESSION: a
 * claude CLI that sees it treats itself as a nested subagent session and
 * silently turns OFF transcript persistence — which breaks `--resume`-based
 * continuity (respawn after a tmux session dies, role switch) for every bot.
 *
 * The poisoning path mirrors SESSION_CLI_HOME_ENV_KEYS: pm2 persists the env
 * of whichever process ran `botmux start/restart` (or raw `pm2 start`) into
 * every managed app, so one self-upgrade issued from a bot session bakes the
 * issuing session's markers into all daemons; the next time the shared tmux
 * server is (re)born it forks from the poisoned daemon, seeds its global env
 * with the markers, and every bot CLI on the machine stops saving transcripts.
 *
 * CLAUDE_EFFORT is deliberately absent: it is a behavior knob a user or
 * per-bot env may legitimately set, not a session-identity marker.
 */
export const CLAUDE_SESSION_MARKER_ENV_KEYS = [
  'CLAUDECODE',
  'CLAUDE_CODE_CHILD_SESSION',
  'CLAUDE_CODE_SESSION_ID',
  'CLAUDE_CODE_ENTRYPOINT',
  'CLAUDE_CODE_EXECPATH',
  'CLAUDE_PID',
] as const;

/**
 * Runtime markers that belong only to a v3 workflow/goal worker.
 *
 * A workflow worker may invoke `botmux restart`; PM2 persists that caller env
 * into the long-lived daemons. If these keys survive, every ordinary worker
 * forked by those daemons mistakes itself for a workflow worker: it skips
 * screen/status updates and goal-only CLI restrictions leak into chat
 * sessions. Keep the complete file-backed goal contract together with the
 * workflow identity fields so a partial scrub cannot leave a normal worker in
 * a hybrid mode.
 *
 * Do not apply this scrub at worker.ts boot: real workflow workers share that
 * entry point and receive these keys explicitly from the ephemeral pool.
 */
export const WORKFLOW_WORKER_ENV_KEYS = [
  'BOTMUX_WORKFLOW',
  'BOTMUX_WORKFLOW_PTY_LOG_PATH',
  'BOTMUX_WORKFLOW_RUN_ID',
  'BOTMUX_WORKFLOW_NODE_ID',
  'BOTMUX_GOAL_PATH',
  'BOTMUX_GOAL_INPUTS_PATH',
  'BOTMUX_GOAL_OUTPUT_DIR',
  'BOTMUX_GOAL_MANIFEST_PATH',
  'BOTMUX_GOAL_ATTEMPT_DIR',
  'BOTMUX_V3_GOAL',
] as const;

/** Remove workflow-only identity from a non-workflow process boundary. */
export function scrubWorkflowWorkerEnv(env: NodeJS.ProcessEnv): void {
  for (const key of WORKFLOW_WORKER_ENV_KEYS) delete env[key];
}

/**
 * Configuration of a dedicated core-only service (index-core-only.ts: the WeCom
 * managed core, `botmux serve --api-only`). Whenever BOTMUX_CORE_ONLY=1,
 * bot-registry ignores bots.json and synthesizes the service's single apiOnly
 * bot from these keys; core-only workers keep them (strict envPolicy included)
 * so they load the same synthetic config. The service also exports
 * BOTMUX_CORE_ONLY_DATA_DIR, the inert marker of its dedicated store (see
 * pinCoreOnlyServiceDataDir).
 *
 * BOTMUX_NATIVE_GATEWAY_CORE marks the one kind of core-only service a native
 * gateway's managed-core launcher starts (core/runtime-mode.ts decides from it).
 *
 * The service's workers inherit the family, and on the PTY backend so do its
 * CLI sessions — except the bot profile and the native gateway flags, which stop
 * at the CLI boundary (REDACTED_CHILD_ENV_KEYS). A `botmux start/restart` typed
 * in such a session must not hand it to the fleet: every supervised daemon would
 * boot the core's fake apiOnly bot instead of its own Feishu bot (see
 * scrubCoreOnlyServiceEnv).
 */
export const CORE_ONLY_SERVICE_ENV_KEYS = [
  'BOTMUX_CORE_ONLY',
  'BOTMUX_CORE_ONLY_DATA_DIR',
  'BOTMUX_NATIVE_GATEWAY_CORE',
  'BOTMUX_NATIVE_GATEWAY_MERGED_TURNS',
  'BOTMUX_CORE_BOT_CONFIG',
  'BOTMUX_API_ONLY_BOT',
  'BOTMUX_API_PORT',
  'BOTMUX_CORE_CLI',
  'BOTMUX_CORE_MODEL',
  'BOTMUX_CORE_BACKEND',
  'BOTMUX_CORE_WORKING_DIR',
  'BOTMUX_CORE_STATE_DIR',
  'BOTMUX_CORE_SKIP_DOTENV',
  'BOTMUX_CORE_CODEX_AUTH_SYNC',
  // A managed core's own terminal-proxy base (im/wecom/config/managed-core-env.ts).
  // The core entry consumes it before any worker starts; listed here so a fleet
  // can never inherit it even if it did reach a session.
  'BOTMUX_CORE_WEB_PROXY_BASE_PORT',
  // The customization store a native gateway hands its core
  // (core/runtime-mode.ts NATIVE_GATEWAY_CUSTOMIZATION_DIR_ENV): the core's
  // workers resolve prompt overrides from it, so they need it (strict envPolicy
  // included). It stops at the CLI boundary (redactChildEnv), and a fleet
  // started from anywhere inside the service drops it with the rest.
  'BOTMUX_CORE_CUSTOMIZATION_DIR',
] as const;

/**
 * Freeze a core-only service's dedicated store (index-core-only.ts) and mark it.
 *
 * SESSION_DATA_DIR alone cannot tell a core-only store from a fleet's once it
 * reaches a session, and BOTMUX_CORE_ONLY never reaches a tmux/zellij pane (the
 * pane only receives BOTMUX_INJECTED_ENV_KEYS). The marker rides that list next
 * to SESSION_DATA_DIR, so a session on every backend still knows whose store it
 * carries. It is inert: nothing derives an identity from it (bot-registry keys
 * core-only synthesis off BOTMUX_CORE_ONLY alone), so a pane's own `botmux`
 * commands behave exactly as without it.
 */
export function pinCoreOnlyServiceDataDir(env: NodeJS.ProcessEnv, dataDir: string): void {
  env.SESSION_DATA_DIR = dataDir;
  env.BOTMUX_CORE_ONLY_DATA_DIR = dataDir;
}

/** True when `env` came from a dedicated core-only service: the service process,
 * its workers, or one of its sessions on any backend. */
export function inheritedFromCoreOnlyService(env: NodeJS.ProcessEnv): boolean {
  return env.BOTMUX_CORE_ONLY === '1' || Boolean(env.BOTMUX_CORE_ONLY_DATA_DIR?.trim());
}

/**
 * Remove what a core-only service left in an environment that is about to become
 * a fleet member's. Any other environment (a Feishu session, an ordinary shell) is
 * left exactly as it is.
 *
 * The service's own store is never the fleet's, so SESSION_DATA_DIR goes when it
 * is that store: the marker names it; a core started before the marker existed
 * pinned SESSION_DATA_DIR to its store itself. A different, explicitly set value
 * (`SESSION_DATA_DIR=… botmux start` typed in such a session) is kept.
 */
export function scrubCoreOnlyServiceEnv(env: NodeJS.ProcessEnv): void {
  if (!inheritedFromCoreOnlyService(env)) return;
  const coreDataDir = env.BOTMUX_CORE_ONLY_DATA_DIR?.trim();
  // The service's own wrapper directory, while the markers it is derived from
  // are still here (they are removed just below).
  dropCoreOnlyWrapperDir(env, coreDataDir || env.SESSION_DATA_DIR?.trim());
  if (env.BOTMUX_NO_CLAIM === MANAGED_CORE_NO_CLAIM_ENV.BOTMUX_NO_CLAIM) delete env.BOTMUX_NO_CLAIM;
  if (!coreDataDir || env.SESSION_DATA_DIR?.trim() === coreDataDir) delete env.SESSION_DATA_DIR;
  for (const key of CORE_ONLY_SERVICE_ENV_KEYS) delete env[key];
}

/**
 * The wrapper-claim opt-out a managed WeCom core is started with
 * (im/wecom/config/managed-core-env.ts), so a core never repoints the global
 * `botmux`. Its sessions inherit it; a fleet started from one must not, or a
 * `bun run use:here` in any Feishu session would quietly skip the claim
 * (scripts/claim-botmux-bin.mjs is the reader).
 */
export const MANAGED_CORE_NO_CLAIM_ENV = { BOTMUX_NO_CLAIM: '1' } as const;

/**
 * A core-only service's `botmux` wrapper directory — `<its store>/bin`, the way
 * resolveBotmuxWrapperBinDir (core/botmux-wrapper.ts) derives it in core-only,
 * realpath included — reaches its sessions as BOTMUX_WRAPPER_BIN and at the
 * front of PATH. Handed to a fleet, every Feishu daemon would write its wrapper
 * into that directory instead of ~/.botmux/bin, and every Feishu session would
 * resolve `botmux` there: through another install's wrapper, and to nothing
 * once the connection's store is deleted. Drop exactly that directory: an
 * explicit BOTMUX_WRAPPER_BIN naming any other directory (a candidate build's,
 * see CLAUDE.md) and every other PATH entry stay, in order.
 */
function dropCoreOnlyWrapperDir(env: NodeJS.ProcessEnv, coreDataDir: string | undefined): void {
  if (!coreDataDir) return;
  const lexical = join(coreDataDir, 'bin');
  const forms = new Set([lexical, canonicalPath(lexical)]);
  const explicit = env.BOTMUX_WRAPPER_BIN?.trim();
  if (explicit && (forms.has(explicit) || forms.has(canonicalPath(explicit)))) delete env.BOTMUX_WRAPPER_BIN;
  if (env.PATH !== undefined) {
    env.PATH = env.PATH.split(pathDelimiter).filter(entry => !forms.has(entry)).join(pathDelimiter);
  }
}

/** realpath, also for a directory that no longer exists (a deleted connection's
 * store): its nearest existing ancestor is resolved and the rest appended, so
 * `/var/…` and `/private/var/…` still compare equal on macOS. */
function canonicalPath(path: string): string {
  try {
    return realpathSync(path);
  } catch {
    const parent = dirname(path);
    return parent === path ? path : join(canonicalPath(parent), basename(path));
  }
}

/**
 * The loopback values a core-only service freezes into its own environment
 * (index-core-only.ts; a managed WeCom core is also handed them by
 * im/wecom/config/managed-core-env.ts): its workers bind their web terminals
 * there and its terminal links name that host. Everything the service starts
 * inherits them, its sessions included — none of it is a fleet setting.
 */
export const CORE_ONLY_FROZEN_LOOPBACK_ENV = {
  BOTMUX_WORKER_HTTP_HOST: '127.0.0.1',
  WEB_EXTERNAL_HOST: '127.0.0.1',
} as const;

/**
 * `source` without the loopback values a core-only service froze, for use as
 * where a fleet's lifecycle settings are taken from. Only when `invoker` came
 * from such a service, and only a value still equal to the frozen one: a value
 * set explicitly to something else is kept, the same rule
 * scrubCoreOnlyServiceEnv applies to SESSION_DATA_DIR. Any other invoker gets
 * `source` itself back, untouched.
 */
export function withoutCoreOnlyFrozenLoopback<T extends Partial<Record<string, string | undefined>>>(
  source: T,
  invoker: NodeJS.ProcessEnv,
): T {
  if (!inheritedFromCoreOnlyService(invoker)) return source;
  const kept: Partial<Record<string, string | undefined>> = { ...source };
  for (const [key, frozen] of Object.entries(CORE_ONLY_FROZEN_LOOPBACK_ENV)) {
    if (kept[key] === frozen) delete kept[key];
  }
  return kept as T;
}

/** Boundary-only companion to the markers. A CLAUDE_EFFORT inherited THROUGH
 *  pm2 → daemon → worker is indistinguishable from the issuing Claude
 *  session's own override and would silently pin that session's
 *  behavior/cost/latency onto every bot, so the boundary scrub drops it. It
 *  stays OUT of REDACTED_CHILD_ENV_KEYS / the pane unset / the server-global
 *  scrub, which keeps the supported config channels working: per-bot `env`
 *  (injected after redact on every backend, PTY included) and — on the
 *  shell-wrapped backends (tmux/zellij) — the pane shell's own profile. The
 *  ambient "export it in the shell that runs `botmux start`" channel is
 *  deliberately sacrificed: at that boundary it cannot be told apart from
 *  contamination. */
const BOUNDARY_ONLY_CLAUDE_ENV_KEYS = ['CLAUDE_EFFORT'] as const;

/** Delete inherited Claude session markers (CLAUDE_SESSION_MARKER_ENV_KEYS,
 *  plus BOUNDARY_ONLY_CLAUDE_ENV_KEYS) from `env` in place. Called at the same
 *  botmux-owned process boundaries as scrubSessionCliHomeEnv — pm2 invocation
 *  env (cli.ts pm2Env), daemon boot (index-daemon.ts), worker boot (worker.ts)
 *  — so a daemon (re)started from inside a Claude session never carries that
 *  session's identity into anything it forks (workers, the shared tmux
 *  server). */
export function scrubClaudeSessionMarkerEnv(env: NodeJS.ProcessEnv): void {
  for (const key of CLAUDE_SESSION_MARKER_ENV_KEYS) delete env[key];
  for (const key of BOUNDARY_ONLY_CLAUDE_ENV_KEYS) delete env[key];
}

/**
 * Dashboard-only Feishu/Lark H5 passwordless-login configuration. Every key in
 * this family is read by ONE consumer — resolveDashboardH5AuthConfig() in
 * src/dashboard/h5-auth.ts, inside the dashboard process — and by nothing else
 * in the fleet. A session's CLI child has no reason to see any of it, and
 * `..._APP_SECRET` is a full Feishu app credential: whoever holds it can mint
 * app_access_token for the H5 login app, i.e. forge the identity the Dashboard
 * authenticates on. The daemon loads ~/.botmux/.env wholesale (index-daemon.ts
 * dotenv), so without this scrub the secret rode into every PTY/direct CLI
 * child and every one-shot the daemon forks (session group-title).
 *
 * Redaction is BOTH belt and braces:
 *  - these exact names sit in REDACTED_CHILD_ENV_KEYS, which also drives the
 *    tmux pane wrapper's `unset` clause and the tmux client-env strip;
 *  - redactChildEnv() additionally sweeps the whole
 *    {@link DASHBOARD_H5_ENV_PREFIX}, so a future H5 knob is redacted the day
 *    it is added rather than the day someone remembers this list.
 */
export const DASHBOARD_H5_ENV_PREFIX = 'BOTMUX_DASHBOARD_FEISHU_H5_';

export const DASHBOARD_H5_ENV_KEYS = [
  'BOTMUX_DASHBOARD_FEISHU_H5_ENABLED',
  'BOTMUX_DASHBOARD_FEISHU_H5_BRAND',
  'BOTMUX_DASHBOARD_FEISHU_H5_APP_ID',
  'BOTMUX_DASHBOARD_FEISHU_H5_APP_SECRET',
  'BOTMUX_DASHBOARD_FEISHU_H5_ALLOWED_OPEN_IDS',
  'BOTMUX_DASHBOARD_FEISHU_H5_ENTRY_PATH',
  'BOTMUX_DASHBOARD_FEISHU_H5_SESSION_TTL_MS',
  'BOTMUX_DASHBOARD_FEISHU_H5_SECURE_COOKIE',
  'BOTMUX_DASHBOARD_FEISHU_H5_TRUSTED_PROXY_HOPS',
] as const;

/**
 * Delete the entire Dashboard-only Feishu H5 login family from `env` IN PLACE:
 * every named key in {@link DASHBOARD_H5_ENV_KEYS} plus a
 * {@link DASHBOARD_H5_ENV_PREFIX} sweep, so a knob added tomorrow is stripped
 * the day it ships rather than the day someone extends the list.
 *
 * The Dashboard is the family's ONLY consumer, and it receives the values by
 * dotenv-loading ~/.botmux/.env itself (index-dashboard.ts) — NOT through the
 * shared PM2 env block (the H5 keys are deliberately absent from
 * DAEMON_ENV_KEYS). Every other botmux-owned process must therefore hold none
 * of it. Call sites:
 *  - index-daemon.ts boot: the daemon dotenv-loads the same .env wholesale, so
 *    it must drop the family right after dotenv — a daemon holding the H5
 *    APP_SECRET can mint app_access_token for the Dashboard's login app.
 *  - core/maintenance.ts detachedRestartEnv(): the detached `botmux restart`
 *    the DASHBOARD spawns (update/restart button) inherits the dashboard's env,
 *    which legitimately holds the secrets; the restart driver does not need
 *    them and must not carry them toward the fleet supervisor.
 * redactChildEnv() keeps its own equivalent strip as the second line of
 * defense at every CLI-child boundary (PTY/tmux pane unset/one-shot).
 */
export function stripDashboardH5Env(env: NodeJS.ProcessEnv): void {
  for (const key of DASHBOARD_H5_ENV_KEYS) delete env[key];
  for (const key of Object.keys(env)) {
    if (key.startsWith(DASHBOARD_H5_ENV_PREFIX)) delete env[key];
  }
}

/**
 * Dashboard-only cross-replica peer forwarding env family (`BOTMUX_PEER_FORWARD_*`).
 * Holding `BOTMUX_PEER_FORWARD_SECRET` allows signing internal `POST /__peer/trigger`
 * requests (including `allowOwnerActor: true`), so it MUST remain strictly
 * Dashboard-only — loaded via `dashboard-env.ts` and stripped from every child
 * process, daemon, supervisor, detached restart, and tmux pane wrapper.
 */
export const PEER_FORWARD_ENV_PREFIX = 'BOTMUX_PEER_FORWARD_';

export const PEER_FORWARD_ENV_KEYS = [
  'BOTMUX_PEER_FORWARD_SECRET',
  'BOTMUX_PEER_FORWARD_HOST',
  'BOTMUX_PEER_FORWARD_PORT',
] as const;

export function stripPeerForwardEnv(env: NodeJS.ProcessEnv): void {
  for (const key of PEER_FORWARD_ENV_KEYS) delete env[key];
  for (const key of Object.keys(env)) {
    if (key.startsWith(PEER_FORWARD_ENV_PREFIX)) delete env[key];
  }
}

/**
 * Terminal/interactivity fingerprints of whichever process invoked a pm2
 * mutation. pm2 persists the caller's env into every managed app (and into
 * dump.pm2 for resurrect), so a `botmux restart` issued from an agent's
 * non-interactive shell — Claude Code / Codex tool shells export NO_COLOR=1,
 * CODEX_CI=1, PAGER=cat, plus the terminal-app identity of whatever terminal
 * hosted them — bakes "you have no colors, you are in CI" into every daemon,
 * which every worker and session PTY then inherits: all bot CLI TUIs render
 * colorless, and TERMINFO can even point at a terminal app's private terminfo
 * dir. A daemon is a headless service: every key here describes the invoker's
 * terminal or harness, never the machine, so deleting them at the pm2
 * boundary is always correct. Session PTYs set their own TERM (the backends
 * spawn with name 'xterm-256color'), and a user who wants genuinely colorless
 * bots keeps the per-bot `env` channel — like CLAUDE_EFFORT, the ambient
 * "export it in the shell that runs `botmux restart`" channel is sacrificed
 * because at this boundary it cannot be told apart from contamination.
 */
export const INVOKER_TERMINAL_ENV_KEYS = [
  // Color semantics
  'NO_COLOR',
  'FORCE_COLOR',
  'CLICOLOR',
  'CLICOLOR_FORCE',
  // Terminal identity. TERMINFO is a single-directory override that terminal
  // apps export for their own private terminfo bundle — invoker-scoped.
  // TERMINFO_DIRS is deliberately ABSENT: it is a search-path list that
  // NixOS/home-manager and custom-ncurses setups configure machine-wide, and
  // deleting it would break terminfo resolution for every PTY on such hosts.
  'TERM',
  'COLORTERM',
  'TERMINFO',
  'TERM_PROGRAM',
  'TERM_PROGRAM_VERSION',
  'TERM_SESSION_ID',
  // Orca pins these to the relay version that launched the invoking terminal.
  // Keeping them in a daemon bypasses the updated ~/.orca-relay/bin/orca
  // defaults after Orca reconnects or upgrades, so /adopt queries a stale socket.
  'ORCA_RELAY_DIR',
  'ORCA_RELAY_SOCKET_PATH',
  'ORCA_RELAY_CREDENTIAL_FILE',
  'ORCA_RELAY_NODE_PATH',
  // CI / agent-harness flags
  'CI',
  'CODEX_CI',
  // The thread whose shell this is. Handed on to a session, it makes the hooks of
  // the session's own Codex take that for one nested in the thread
  // (user-prompt-hook-command.ts).
  'CODEX_THREAD_ID',
  // Non-interactive pager pins agent shells export for their own subcommands
  'PAGER',
  'GIT_PAGER',
  'GH_PAGER',
] as const;

/** Delete inherited invoker-terminal fingerprints from `env` in place. */
export function scrubInvokerTerminalEnv(env: NodeJS.ProcessEnv): void {
  for (const key of INVOKER_TERMINAL_ENV_KEYS) delete env[key];
}

/**
 * Env vars that must never reach a spawned CLI child. The bot's IM-app creds
 * (a child CLI's own Lark OAuth reads `process.env.LARK_APP_ID` as the app to
 * authorize and gets hijacked by the botmux IM app → no docs scopes → 403
 * loop), daemon-side GitHub API tokens, the Dashboard-only Feishu H5 login
 * credentials (DASHBOARD_H5_ENV_KEYS), and claude-code's session markers
 * (CLAUDE_SESSION_MARKER_ENV_KEYS). The
 * child resolves Lark via the namespaced `BOTMUX_LARK_APP_ID` or via bots.json
 * on disk (im/lark/client.ts); the worker keeps its own bare creds
 * (worker-pool.ts forkWorker) for lark-upload — only the *child* is redacted.
 *
 * Two leak vectors, two layers (both keyed off this list):
 *  - PTY / direct spawn: `redactChildEnv()` deletes them from the env object.
 *  - tmux: the new pane inherits the tmux *server's* global env, which the
 *    client env can't override, so the shell wrapper `unset`s them before exec
 *    (see SHELL_WRAPPER_SCRIPT in tmux-backend.ts).
 */
export const COMPANION_STARTUP_ENV_KEYS = [
  'BOTMUX_COMPANION_SECRET_FILE',
  'BOTMUX_COMPANION_BOT_APP_ID',
] as const;

/** Remove companion authority from processes that never serve its API. */
export function stripCompanionStartupEnv(env: NodeJS.ProcessEnv): void {
  for (const key of COMPANION_STARTUP_ENV_KEYS) delete env[key];
}

/**
 * Dynamic linker / preload injection env keys that must never cross into
 * spawned CLI children or external members. On macOS, SIP strips `DYLD_*` from
 * platform binaries, but user-installed runtimes (bun, node, python, git, CLI
 * agents) honor inherited `DYLD_*` variables verbatim, turning any leaked
 * preload/library path into arbitrary code execution inside the child.
 *
 * Belt and braces (matching DASHBOARD_H5_ENV_*):
 *  - these exact names sit in REDACTED_CHILD_ENV_KEYS so the tmux pane wrapper
 *    `unset`s them before exec and `tmuxEnv()` strips them from client env;
 *  - {@link stripDynamicLoaderEnv} additionally sweeps every `DYLD_*` prefix
 *    key inside `redactChildEnv()` and `scrubExternalMemberEnv()`.
 *
 * `LD_LIBRARY_PATH` is intentionally excluded from the general child list
 * (custom Linux hosts/sandboxes may legitimately need it), while strict
 * ByteCloud containment (`scrubBytedcliBrokerEnv`) continues to strip all
 * `LD_*` and `DYLD_*` loader overrides.
 */
export const DYLD_ENV_PREFIX = 'DYLD_';

export const DYNAMIC_LOADER_INJECTION_ENV_KEYS = [
  'LD_PRELOAD',
  'LD_AUDIT',
  'DYLD_INSERT_LIBRARIES',
  'DYLD_LIBRARY_PATH',
  'DYLD_FRAMEWORK_PATH',
  'DYLD_FALLBACK_LIBRARY_PATH',
  'DYLD_FALLBACK_FRAMEWORK_PATH',
  'DYLD_FORCE_FLAT_NAMESPACE',
] as const;

/** Delete dynamic-linker preload/injection env keys (`LD_PRELOAD`, `LD_AUDIT`, and all `DYLD_*`) in place. */
export function stripDynamicLoaderEnv(env: NodeJS.ProcessEnv): void {
  for (const key of DYNAMIC_LOADER_INJECTION_ENV_KEYS) delete env[key];
  for (const key of Object.keys(env)) {
    if (key.startsWith(DYLD_ENV_PREFIX)) delete env[key];
  }
}

export const REDACTED_CHILD_ENV_KEYS = [
  // Host-only API routing may contain private CONNECT proxy credentials.
  'BOTMUX_BYTEDCLI_API_PROXY_ROUTES',
  'BOTMUX_BYTEDCLI_API_DIRECT_ROUTES',
  // Host-only DoAs discovery/cache locations point at protected login state and
  // must not reveal the cache path to a session CLI child.
  'BOTMUX_BYTEDCLI_GDPR_DOAS_BIN',
  'BOTMUX_BYTEDCLI_GDPR_DOAS_TMPDIR',
  'BOTMUX_BYTEDCLI_GDPR_DOAS_IDENTITY_DIR',
  // Dedicated core configuration belongs to the host/worker boundary. It can
  // contain per-bot env values, including names removed at the CLI boundary.
  'BOTMUX_CORE_BOT_CONFIG',
  // The native gateway core mark stops here too: a core-only service started
  // from inside one of its CLI sessions (`botmux serve --api-only`) is a bare
  // core, with no gateway polling its asks.
  'BOTMUX_NATIVE_GATEWAY_CORE',
  'BOTMUX_NATIVE_GATEWAY_MERGED_TURNS',
  'LARK_APP_ID',
  'LARK_APP_SECRET',
  // Feishu/Lark user & tenant bearer tokens: must never bleed across process
  // boundaries from a daemon/worker/dashboard into spawned CLI children or
  // shared tmux server global env. Governed lark-cli wrappers and proxies
  // inject per-call credentials explicitly only at execution time.
  'FEISHU_USER_ACCESS_TOKEN',
  'LARKSUITE_CLI_USER_ACCESS_TOKEN',
  'LARKSUITE_CLI_TENANT_ACCESS_TOKEN',
  'GITHUB_TOKEN',
  'GH_TOKEN',
  'ONCALL_SERVICE_SECRET',
  'ONCALL_IDENTITY_APP_ID',
  'ONCALL_IDENTITY_APP_SECRET',
  'ONCALL_IDENTITY_BRAND',
  // Dynamic linker preload/injection overrides (Linux LD_PRELOAD/LD_AUDIT and
  // macOS DYLD_* family) — listed by exact name so the tmux pane wrapper unsets
  // them too; redactChildEnv() additionally sweeps the entire DYLD_ prefix.
  ...DYNAMIC_LOADER_INJECTION_ENV_KEYS,
  // node:child_process.fork() injects these into the worker so Node can attach
  // its IPC channel on startup. They belong to that exact parent/worker edge.
  // Forwarding them to an ordinary child (notably a Python Remote Runner which
  // then launches a Node CLI) makes the nested Node process treat an unrelated
  // fd as IPC and can abort in uv__io_poll with errno == EEXIST.
  'NODE_CHANNEL_FD',
  'NODE_CHANNEL_SERIALIZATION_MODE',
  // Startup-only private secret-file path. A session CLI is not the local
  // companion process and must not learn even the credential's location.
  // Kept as a literal because this boundary module is dependency-free.
  ...COMPANION_STARTUP_ENV_KEYS,
  // Dashboard-only Feishu H5 login config/credential family — see
  // DASHBOARD_H5_ENV_KEYS. Listed by exact name (not only swept by prefix in
  // redactChildEnv) so the tmux pane wrapper `unset`s them too: on that backend
  // the pane inherits the tmux SERVER's global env, which the client env cannot
  // override.
  ...DASHBOARD_H5_ENV_KEYS,
  ...PEER_FORWARD_ENV_KEYS,
  ...CLAUDE_SESSION_MARKER_ENV_KEYS,
  // Parent-tmux client vars: when the daemon itself was started inside a tmux
  // session, process.env carries TMUX (server socket path) + TMUX_PANE. Leaking
  // these into a spawned CLI makes tmux-aware tools (codex integrates with tmux)
  // try to talk to the daemon's PARENT tmux server — which does not exist inside
  // the file sandbox (fresh /tmp tmpfs), so the connect() ENOENTs and the CLI
  // aborts with "No such file or directory (os error 2)". The tmux/tmux-pipe
  // backends already strip these for their OWN pane launch via tmuxEnv(), but the
  // sandbox path injects childEnv straight into the pane's env(1), so strip at
  // the source. Non-tmux CLIs are unaffected (they don't read TMUX).
  'TMUX',
  'TMUX_PANE',
  // herdr-core client vars, for the same reason: hc sets the terminal pair in
  // every program it runs, and a daemon started inside an hc terminal (or the
  // botmux core's own env) carries the session/socket pair. A CLI inheriting
  // them drives that core instead of starting its own hc. HC_SCOPE stays.
  'HC_SESSION',
  'HC_SOCKET',
  'HC_TERMINAL_ID',
  'HC_TERMINAL_SOCKET',
  // PM2 graceful-exit sentinel (BOTMUX_PM2_GRACEFUL_EXIT_CODE, defined as
  // PM2_GRACEFUL_EXIT_CODE_ENV in pm2-graceful-exit.ts). pm2 bakes it into the
  // daemon/dashboard env so ONLY those two managed cores exit with the sentinel
  // code (90) on graceful stop instead of 0 — otherwise a signal-killed daemon's
  // null→0 code would match stop_exit_codes and suppress crash-autorestart. But
  // it must never reach a session's CLI child: a foreground `botmux serve
  // --api-only` / `daemon` / `dashboard` launched from inside a bot session would
  // inherit the marker and, per gracefulProcessExitCode(), exit 90 on a clean
  // Ctrl+C — a supervisor/launcher then misreads that non-zero code as a crash.
  // Only daemon.ts + dashboard.ts read this key, so stripping it at the child
  // boundary is safe. Kept as a string literal (like the keys above) with a
  // drift-guard test pinning it to PM2_GRACEFUL_EXIT_CODE_ENV.
  'BOTMUX_PM2_GRACEFUL_EXIT_CODE',
  // Daemon-only LinkRef rollout authority. Workers and CLI children receive
  // only the frozen typed turn mode through authenticated IPC.
  'BOTMUX_LINK_REFS_MODE',
  // Set only on the narrow host relay re-exec after it has authenticated the
  // exact live turn. An ordinary child must not inherit or replay either bit.
  'BOTMUX_LINK_REF_TURN_MODE',
  'BOTMUX_HOST_RELAY_AUTHORIZED',
] as const;

/**
 * Session-level CLI data-root pointers: claude-family → CLAUDE_CONFIG_DIR,
 * codex → CODEX_HOME. Botmux computes these PER SESSION (read isolation pins
 * `<BOT_HOME>/claude|codex`; Seed/Relay pin their fork dirs via adapter
 * spawnEnv), so a value INHERITED from the surrounding environment is always
 * stale. The poisoning path: pm2 persists the env of whichever process ran
 * `botmux start/restart` into every managed app (and into dump.pm2 for
 * resurrect), so one self-upgrade issued from a bot session bakes that
 * session's injected CLAUDE_CONFIG_DIR into ALL daemons and workers — and
 * every non-isolated sibling bot then reads/writes that bot's home. Scrubbed
 * at each process boundary botmux owns: the pm2 invocation env (cli.ts
 * pm2Env), daemon boot (index-daemon.ts) and worker boot (worker.ts) — the
 * boot scrubs cover envs pm2 resurrects from a stale dump. Scrubbing
 * process.env (not just the spawned child's env) keeps worker-side resolvers
 * that consult it dynamically — codex submit confirmation / resume fallback /
 * transcript bridge (services/codex-paths.ts), slash-command discovery
 * (core/command-discovery.ts) — consistent with the CLI child.
 *
 * Do NOT pin a "default" instead of deleting: CLAUDE_CONFIG_DIR=~/.claude is
 * not a no-op — once the var is set, Claude Code reads its state file from
 * $CLAUDE_CONFIG_DIR/.claude.json instead of ~/.claude.json, which lacks
 * hasCompletedOnboarding → every non-isolated session reruns first-run
 * onboarding (theme picker + login).
 *
 * GROK_HOME is deliberately ABSENT: botmux never injects it per session (grok
 * has no per-bot isolation, and per-bot env rejects the key — see
 * core/per-bot-env.ts), so it can never carry a sibling bot's home. Its
 * contract is the opposite of per-session: process-level only, where worker
 * and CLI child must resolve the SAME value (the worker installs ready-gate
 * hooks and drains transcripts under it — see services/grok-paths.ts), so
 * scrubbing it on any single side would split-brain that documented
 * configuration channel.
 *
 * QODER_CONFIG_DIR is likewise ABSENT from the unconditional list: Qoder's
 * adapter/session/usage layers all honor an operator-supplied ambient root
 * (daemon environment / trusted .env / per-bot env) for non-isolated
 * sessions, and the read-isolation path pins the per-bot `<BOT_HOME>/qoder`
 * itself. Like ATOMCODE_HOME, only a value that already points at a
 * botmux-managed per-bot qoder root is scrubbed (see
 * isManagedBotHomeQoderPath), so an operator ambient root is preserved.
 */
export const SESSION_CLI_HOME_ENV_KEYS = ['CLAUDE_CONFIG_DIR', 'CODEX_HOME'] as const;

/**
 * Pin the daemon-selected session owner under the public BOTMUX_* contract and
 * the legacy private name used by older wrappers. ownerOpenId is the only
 * authority: every worker backend must call this after config-controlled env
 * merges, and an ownerless session must delete both keys. Otherwise a managed
 * CLI can observe a stale/different app-scoped owner across backends.
 */
export function applySessionOwnerEnv(
  env: NodeJS.ProcessEnv,
  ownerOpenId: string | undefined,
): void {
  if (ownerOpenId) {
    env.BOTMUX_OWNER_OPEN_ID = ownerOpenId;
    env.__OWNER_OPEN_ID = ownerOpenId;
    return;
  }
  delete env.BOTMUX_OWNER_OPEN_ID;
  delete env.__OWNER_OPEN_ID;
}

export function applyOncallTraceDirEnv(env: NodeJS.ProcessEnv, traceDir: string | undefined): void {
  if (traceDir) env.BOTMUX_ONCALL_TRACE_DIR = traceDir;
  else delete env.BOTMUX_ONCALL_TRACE_DIR;
}

/** Host-owned locator used by login-shell PATH restoration. A bot or trigger
 * override must never select a different capture directory. */
export const ONCALL_BYTEDCLI_TRACE_BIN_ENV = 'BOTMUX_ONCALL_BYTEDCLI_TRACE_BIN';

export function applyOncallBytedcliTraceBinEnv(env: NodeJS.ProcessEnv, traceBinDir?: string): void {
  if (traceBinDir) env[ONCALL_BYTEDCLI_TRACE_BIN_ENV] = traceBinDir;
  else delete env[ONCALL_BYTEDCLI_TRACE_BIN_ENV];
}

/** Delete inherited session-level CLI data-root pointers from `env` in place
 *  (see SESSION_CLI_HOME_ENV_KEYS). Values a session actually needs are
 *  computed and re-set AFTER this scrub (worker isolation pins / adapter
 *  spawnEnv).
 *
 *  ATOMCODE_HOME is an operator-configurable ambient path for non-isolated bots
 *  (like HERMES_HOME/GROK_HOME), so a legitimate host value is preserved. Only
 *  botmux-MANAGED isolation roots (`<botmuxHome>/bots/<appId>[/users/<openId>]/
 *  atomcode`) are deleted here: they are session-scoped state that a fresh
 *  core/worker boot must not inherit (the per-spawn redirect recomputes them).
 *  This deletion must NOT key on `BOTMUX === '1'`: worker-pool forks every
 *  production worker with `BOTMUX=1` as a trusted daemon->worker child, and
 *  worker.ts runs this scrub at module load — the marker would erase the
 *  operator's daemon-inherited ATOMCODE_HOME for a non-isolated AtomCode bot and
 *  make --data-dir fall back to ~/.atomcode (review #6146069210). Pane-origin
 *  arbitrary values carrying session markers are stripped by
 *  scrubSessionTurnMarkerEnv at fleet entrypoints, which call that scrub before
 *  this one (daemon / supervisor / dashboard / topic-indexer boot). */
/**
 * Expand a leading `~` the same way `atomcodeDataDir` does (the passed env's
 * HOME first, then the OS home), so a configured `~/.botmux/...` root compares
 * equal to the absolute path the adapter actually uses (R5 review finding 1).
 */
function expandEnvTilde(p: string, home: string): string {
  if (p === '~') return home;
  if (p.startsWith('~/')) return join(home, p.slice(2));
  return p;
}

/**
 * Resolve a path lexically (after tilde expansion) and, when it exists, through
 * symlinks so a symlinked botmux home (e.g. /home/u -> /data00/home/u) compares
 * equal.
 */
function canonicalEnvPath(p: string, home: string): string {
  const resolved = resolve(expandEnvTilde(p, home));
  try {
    return realpathSync(resolved);
  } catch {
    return resolved;
  }
}

/**
 * The authoritative bots root for a process env:
 * `<dirname(SESSION_DATA_DIR)>/bots`. SESSION_DATA_DIR is `<botmuxHome>/data`
 * on the fleet and `<botmuxHome>/core-only/<botId>/data` for core-only.
 * Returns undefined when SESSION_DATA_DIR is absent, so callers never guess a
 * managed root from a generic directory name.
 */
function botsRootFromSessionDataDir(sessionDataDir: string | undefined, home: string): string | undefined {
  const sd = sessionDataDir?.trim();
  if (!sd) return undefined;
  return join(dirname(resolve(expandEnvTilde(sd, home))), 'bots');
}

/** A single path segment that cannot be a traversal/separator trick. */
function isSafeRootSegment(segment: string): boolean {
  return segment.length > 0 && segment !== '.' && segment !== '..' && !/[\\/]/.test(segment);
}

/**
 * True only when `value` is EXACTLY one of the two botmux-MANAGED AtomCode
 * isolation roots under the authoritative bots root derived from
 * `sessionDataDir`:
 *   `<botsRoot>/<appId>/atomcode`
 *   `<botsRoot>/<appId>/users/<openId>/atomcode`
 * Trailing separators are tolerated (path.relative normalizes them away), but
 * descendants such as `<appId>/atomcode/custom` are NOT roots and must not be
 * deleted; paths merely containing a `bots/<segment>/atomcode` segment
 * elsewhere (e.g. `/opt/bots/personal/atomcode`) are ambient data roots and
 * must not match (review #6147295874 finding 3; R5 review #6149015641 finding 1).
 * `home` is the HOME of the env being scrubbed (defaults to the process HOME).
 */
export function isManagedBotHomeAtomcodePath(
  value: string | undefined,
  sessionDataDir?: string,
  home?: string,
): boolean {
  return isManagedBotHomeCliDataPath(value, 'atomcode', sessionDataDir, home);
}

/**
 * Same exact-root predicate for the per-bot Qoder isolation root:
 *   `<botsRoot>/<appId>/qoder`
 *   `<botsRoot>/<appId>/users/<openId>/qoder`
 * Operator-supplied ambient QODER_CONFIG_DIR values (daemon env / trusted .env
 * / per-bot env pointing at an arbitrary root) do not match and are preserved.
 */
export function isManagedBotHomeQoderPath(
  value: string | undefined,
  sessionDataDir?: string,
  home?: string,
): boolean {
  return isManagedBotHomeCliDataPath(value, 'qoder', sessionDataDir, home);
}

function isManagedBotHomeCliDataPath(
  value: string | undefined,
  cliSubdir: string,
  sessionDataDir?: string,
  home?: string,
): boolean {
  if (!value) return false;
  const trimmedValue = value.trim();
  if (!trimmedValue) return false;
  const effectiveHome = home?.trim() || process.env.HOME?.trim() || homedir();
  const botsRoot = botsRootFromSessionDataDir(sessionDataDir, effectiveHome);
  if (!botsRoot) return false;

  const candidateLexical = resolve(expandEnvTilde(trimmedValue, effectiveHome));
  const candidates = [candidateLexical];
  const candidateCanonical = canonicalEnvPath(trimmedValue, effectiveHome);
  if (candidateCanonical !== candidateLexical) candidates.push(candidateCanonical);

  const rootLexical = resolve(botsRoot);
  const roots = [rootLexical];
  const rootCanonical = canonicalEnvPath(botsRoot, effectiveHome);
  if (rootCanonical !== rootLexical) roots.push(rootCanonical);

  for (const root of roots) {
    for (const candidate of candidates) {
      const rel = relative(root, candidate);
      if (rel === '' || rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel)) continue;
      const parts = rel.split(sep).filter(Boolean);
      const exactRoot =
        (parts.length === 2
          && parts[1] === cliSubdir
          && isSafeRootSegment(parts[0]!))
        || (parts.length === 4
          && parts[1] === 'users'
          && parts[3] === cliSubdir
          && isSafeRootSegment(parts[0]!)
          && isSafeRootSegment(parts[2]!));
      if (exactRoot) return true;
    }
  }
  return false;
}

export function scrubSessionCliHomeEnv(env: NodeJS.ProcessEnv): void {
  for (const key of SESSION_CLI_HOME_ENV_KEYS) delete env[key];
  if (isManagedBotHomeAtomcodePath(env.ATOMCODE_HOME, env.SESSION_DATA_DIR, env.HOME)) {
    delete env.ATOMCODE_HOME;
  }
  // Qoder keeps its operator ambient QODER_CONFIG_DIR for non-isolated
  // sessions; only a stale value pointing at another bot's managed qoder root
  // is removed (same cross-bot boundary as AtomCode).
  if (isManagedBotHomeQoderPath(env.QODER_CONFIG_DIR, env.SESSION_DATA_DIR, env.HOME)) {
    delete env.QODER_CONFIG_DIR;
  }
}

/**
 * Botmux-managed, session/bot-scoped env keys that reach the CLI pane via the
 * `/usr/bin/env KEY=VAL` wrapper injection (buildBotmuxEnvAssignments), NOT via
 * the tmux client env. They MUST be stripped from the env handed to the `tmux`
 * binary (see tmuxEnv), because the first `tmux new-session` that boots a server
 * copies its client env into the server's *global* environment — which then
 * leaks into every co-tenant session sharing that socket, including the user's
 * own interactive tmux. A leaked `BOTMUX_SESSION_ID` / `BOTMUX_CHAT_ID` makes a
 * plain Claude Code run in the user's terminal believe it is a botmux session
 * and misroute its AskUserQuestion hook to a Lark thread. Stripping is invisible
 * to botmux's own sessions: the pane still gets the correct per-session values
 * from the env(1) injection, which lands after rcfile load.
 *
 * The `BOTMUX` prefix is swept wholesale by {@link isBotmuxManagedTmuxEnvKey}
 * (covers daemon-internal BOTMUX_BOT_INDEX / BOTMUX_QUIET_RESTART / … that were
 * never meant to reach a pane). These non-prefixed keys come from
 * BOTMUX_INJECTED_ENV_KEYS; the bare IM-app creds are folded in from
 * REDACTED_CHILD_ENV_KEYS so a server botmux bootstraps can never seed them
 * into its global env either.
 */
export const BOTMUX_INJECTED_ENV_KEYS = [
  '__OWNER_OPEN_ID',
  'BOTMUX',
  // Application-scoped notification policy for isolated automation instances;
  // carry both through strict workers/panes and scrub stale values on reuse.
  'BOTMUX_LARK_MENTION_POLICY',
  'BOTMUX_LARK_MENTION_APP_ID',
  // Send hard-gate kill-switch: an operator-set false must reach the `botmux
  // send` CLI inside tmux/zellij panes (the default backend), not just the
  // worker. Non-secret boolean; per-pane forwarding also scrubs stale values.
  'BOTMUX_REQUIRE_CROSS_THREAD_ROUTE_DECISION',
  // Trusted runtime wrapper root, refreshed by the worker after env scrubbing.
  'BOTMUX_WRAPPER_BIN',
  // Per-launch Aiden Codex shim configuration. Forward only into the owning
  // pane, and scrub stale values from shared terminal servers and login shells.
  'BOTMUX_AIDEN_CODEX_PARENT_PATH',
  'BOTMUX_AIDEN_CODEX_REAL_BIN',
  'BOTMUX_AIDEN_CODEX_REASONING_EFFORT',
  // Path to the per-launch file holding the Codex shell_environment_policy
  // overrides the aiden-codex PATH shim re-injects past Aiden's argv gate.
  // Scrub like the other shim keys: the path embeds the session data dir and
  // a stale value in a co-tenant pane would point the shim at another
  // session's identity file.
  'BOTMUX_AIDEN_CODEX_SHELL_CONFIG_FILE',
  'SESSION_DATA_DIR',
  // Inert marker that this session's SESSION_DATA_DIR is a core-only service's
  // dedicated store (pinCoreOnlyServiceDataDir). Must travel with it into panes:
  // BOTMUX_CORE_ONLY itself never reaches one, and a fleet started from such a
  // session would otherwise adopt the core's store (scrubCoreOnlyServiceEnv).
  'BOTMUX_CORE_ONLY_DATA_DIR',
  'IS_SANDBOX',
  // botmux ask/hooks use these to locate the daemon and route back to the
  // current session/thread. The worker refreshes them per pane/turn.
  'BOTMUX_SESSION_ID',
  'BOTMUX_SESSION_SCOPE',
  'BOTMUX_CHAT_ID',
  'BOTMUX_ONCALL_TRACE_DIR',
  ONCALL_BYTEDCLI_TRACE_BIN_ENV,
  // Per-launch runtime binding the worker opened for THIS CLI process (spawnCli
  // → WorkerSessionEventScope.beginRuntime). Session-scoped hooks carry it back
  // so the daemon can prove which runtime is signalling: without it
  // SessionController.nativeSignal() falls to its unbound path, which only a
  // settled sole runtime may use — and a restart is by definition unsettled, so
  // the SessionStart ready signal was dropped as `runtime_scope_unproven` and
  // every `/restart` waited out the worker's 45s fallback before reporting a
  // timeout (2026-11-23). It must be on THIS list, not only on childEnv: the
  // pty backend inherits childEnv wholesale, but tmux/zellij panes only receive
  // what buildBotmuxEnvAssignments forwards from here. Being listed also gets a
  // stale id scrubbed from a shared tmux server and unset in co-tenant panes,
  // which a per-launch value needs.
  'BOTMUX_RUNTIME_BINDING_ID',
  // Session-scoped plugin MCP relay. The worker owns the credential-bearing
  // Gateway; the CLI and its native MCP launcher receive only this socket
  // capability plus a fail-closed marker.
  'BOTMUX_MCP_GATEWAY_SOCKET',
  'BOTMUX_MCP_GATEWAY_REQUIRED',
  'BOTMUX_MCP_GATEWAY_INSTALL_ENTRY',
  // AtomCode ACP dynamic MCP server config: normalized JSON that may carry HTTP
  // Bearer headers. The worker synthesizes it per launch into childEnv and the
  // atomcode runner consumes it; tmux/zellij/zmx panes only receive keys on
  // this transport list, so it must ride the same per-pane channel as the MCP
  // socket capability (PTY inherits childEnv wholesale).
  'BOTMUX_ATOMCODE_MCP_SERVERS_JSON',
  // Public per-session plugin action selectors. This lets isolated and remote
  // CLIs validate interactive cards without reading host-only plugin files.
  'BOTMUX_PLUGIN_CARD_ACTION_CAPABILITIES',
  // v3 host effects / schedule delivery need chatType inside the pane.
  'BOTMUX_CHAT_TYPE',
  'BOTMUX_LARK_APP_ID',
  // The EXACT bots.json the daemon loaded (getLoadedConfigPath, frozen host-side
  // and pinned by spawnCli). Injected so a CLI child reads the SAME registry even
  // when the daemon runs under a non-default HOME (`HOME=~/alt botmux start`): the
  // child inherits cwd and the BOTMUX_* family but never HOME, so without this it
  // resolves the *default* ~/.botmux, misses its own appId, and every `botmux
  // send` from inside that session fails "Bot not registered". A path, not a
  // credential (the file it names holds secrets; the name does not).
  //
  // Being on THIS list is load-bearing in three separate ways, so do not move it:
  //  · buildBotmuxEnvAssignments forwards it into tmux/zellij panes (without it,
  //    only the pty backend would be fixed);
  //  · isBotmuxManagedTmuxEnvKey strips it from the tmux CLIENT env, so botmux
  //    never seeds a shared server's GLOBAL env with a fleet's registry path;
  //  · PANE_ENV_UNSET_CLAUSE unsets it in the pane wrapper, so a stale value
  //    already in a co-tenant server's global env cannot outrank the pinned one
  //    (BOTS_CONFIG is the TOP of the registry precedence chain — a stale value
  //    silently redirects the child to a foreign registry).
  'BOTS_CONFIG',
  // Host-owned global config path (config.json by default, but deployments can
  // pin another file). The substitute file guard needs the exact external path
  // in tmux/hc panes and strict child env, not just the default HOME location.
  'BOTMUX_GLOBAL_CONFIG_FILE',
  'BOTMUX_ROOT_MESSAGE_ID',
  // Session owner (standard name; `__OWNER_OPEN_ID` above is the legacy
  // channel). Custom CLI wrappers read it for per-user permission isolation.
  'BOTMUX_OWNER_OPEN_ID',
  // JSON selection path from the detached, nonce-free sessionTag snapshot.
  'BOTMUX_SESSION_TAG_PATH',
  'BOTMUX_TURN_ID',
  'BOTMUX_DISPATCH_ATTEMPT',
  // Resolved display footer for sandboxed `botmux send`; avoids reading the
  // credential-bearing bots.json from inside the child.
  'BOTMUX_BRAND_LABEL',
  // Read-isolation marker + host-owned apiOnly verdict. Both are decided by the
  // worker (gated on sandboxRequested / cfg.apiOnly) and MUST reach the child:
  // inside the sandbox bots.json is denied, so the CLI has no other way to tell
  // "denied because I'm sandboxed (expected)" from "unreadable (real fault)", nor
  // to know its own apiOnly (a no-transport bot's send-cred.json is denied too).
  // Being on this list also means tmuxEnv()/scrubTmuxServerGlobalEnv() strip them
  // when unset — so a stale value cannot leak into a NON-sandboxed pane.
  'BOTMUX_READ_ISOLATION',
  // Current hosted/direct transport verdict; tmux/zellij must not drop it.
  'BOTMUX_LARK_HOSTED',
  // Optional non-secret loopback port range consumed by lark-tool-runner. This
  // exact key is also the sole BOTMUX_* per-bot env exception (per-bot-env.ts):
  // it carries no identity or routing authority and is strictly parsed before
  // either listener starts. Listing it here delivers both daemon env and the
  // bot overlay through tmux/zellij and removes stale shared-server values.
  'BOTMUX_LARK_TOOL_PROXY_PORTS',
  'BOTMUX_API_ONLY',
  // Per-bot display preference for Context / Token usage
  // ('streaming' | 'footer' | 'off') and 5h/7d quota visibility ('true' | 'false').
  // Injected explicitly so sandboxed offline fallback cannot drift to defaults
  // when bots.json is unreadable.
  'BOTMUX_USAGE_DISPLAY',
  'BOTMUX_SHOW_USAGE_QUOTA',
  'BOTMUX_COST_DISPLAY',
  // Host-resolved pricing overrides (custom usdCny / model prices) as JSON, so
  // sandboxed offline sends render the same amount as the host card.
  'BOTMUX_CARD_PRICING',
  'BOTMUX_REPLY_FOOTER',
  // Per-bot local-address policy snapshot for a sandboxed `botmux send`.
  'BOTMUX_HIDE_LOCAL_ADDRESSES',
  // Spawn-time replyDelivery ('send' | 'transcript') this pane's prompt was
  // built with. `botmux send` only uses it to word its post-send hint; a
  // missing value falls back to the send-mode wording.
  'BOTMUX_REPLY_DELIVERY',
  // Normalized sparse reply-style snapshot. Shared/native skill loaders and
  // `botmux send` consume this same session value; it must never enter a
  // co-tenant tmux server's ambient environment.
  'BOTMUX_REPLY_STYLE',
  // Compiled Wiki read-only root & L1 index path (worker-injected per session
  // when compiledWiki is configured and promptInjection !== 'none'; unset when
  // absent or zero-injection so stale values never leak across panes).
  'BOTMUX_WIKI_ROOT',
  'BOTMUX_WIKI_INDEX',
  // Pi deferred long-first-prompt extension reads one exact per-session file.
  'BOTMUX_PI_INITIAL_PROMPT_FILE',
  // The Pi extension consumes this default only when a resume opens a new conversation.
  'BOTMUX_PI_RESUME_FALLBACK_THINKING',
  // Pi system-prompt extension appends Botmux rules after CLI native discovery.
  'BOTMUX_APPEND_SYSTEM_PROMPT',
  'BOTMUX_APPEND_SYSTEM_PROMPT_FILE',
  // Loopback port of the owning daemon's agent-facing IPC. Read-isolated CLIs
  // (whose daemon discovery dir is Seatbelt-denied) need it to reach the
  // session-scoped, capability-gated routes (v3 workflow relay, vc-agent).
  // A port marker, not a credential — every route authenticates independently.
  'BOTMUX_DAEMON_IPC_PORT',
  // Workflow worker's per-spawn SessionStart channel (utils/session-ready-
  // local-signal.ts). Forwarded only into the owning pane; scrubbed from the
  // shared terminal server so a co-tenant pane never sees another spawn's path.
  'BOTMUX_SESSION_READY_SIGNAL_FILE',
  'BOTMUX_SESSION_READY_SIGNAL_NONCE',
  // Deployment-wide coordination mode. In primary mode the in-session CLI
  // must route botmux send through the owning daemon instead of calling the
  // provider directly. This is classification only; IPC auth remains required.
  'BOTMUX_COORDINATION_MODE',
  // Optional shared state root owned by a remote-runner implementation. The
  // public daemon only transports the absolute path; provider-specific layout
  // and credentials remain outside BotMux.
  'BOTMUX_REMOTE_RUNNER_STATE_ROOT',
  // Fail-closed classification hint for macOS read isolation. This is never
  // authority; cmdSend also checks the host-owned marker + live challenge.
  'BOTMUX_READ_ISOLATED',
  // Unguessable pane/profile authority channel. It selects an exact read carve
  // but is not sufficient without the daemon-rotated capability inside it.
  'BOTMUX_ORIGIN_CHANNEL_ID',
  // Workflow node session marker: `botmux skill show` inside a tmux / zellij
  // pane must see it like a PTY child does; being listed also means a stale
  // value in a shared server's global env is unset for ordinary panes.
  'BOTMUX_WORKFLOW_NODE_SESSION',
  // Keep `botmux bots list` and ready-gated CLIs aligned with daemon config.
  'BOTMUX_LARK_LIST_BOTS_API_ENABLED',
  'BOTMUX_LARK_LIST_BOTS_API_TIMEOUT_MS',
  // Host-resolved multi-topic orchestration switch. Managed panes must not
  // inherit a stale value from a co-tenant tmux server.
  'BOTMUX_MULTI_TOPIC_ENABLED',
  // Same for the dispatch task-tree card switch: a file-sandboxed CLI cannot
  // read ~/.botmux/config.json, so the daemon must project the resolved value.
  'BOTMUX_DISPATCH_TASK_TREE_CARD_ENABLED',
  'BOTMUX_READY_COMMAND',
  // Structured end-of-turn idle report command, injected per session for
  // adapters that opt in (dsh-tui). Not a credential and not fatal when absent.
  'BOTMUX_TURN_IDLE_COMMAND',
  // Per-Pi-process native session_start proof nonce: injected past config env,
  // scrubbed for every other CLI and at each session boundary. A stale copy
  // would let another pane's startup proof release this spawn's first prompt.
  'BOTMUX_PI_SUBMIT_READY_NONCE',
  // Per-Pi-process active-session state file path written on `session_start`
  // (startup, /new, /resume, /fork, /clone, /import) so the worker follows
  // in-process transcript rotations cleanly across backends and sandboxes.
  'BOTMUX_PI_SESSION_STATE_FILE',
  // Per-session computed shell command string: the user's own statusLine
  // command that `botmux statusline` chains to after persisting the snapshot.
  // Not a credential — it is what the user already put in their settings.json.
  'BOTMUX_STATUSLINE_CHAIN',
  // Per-CLI-spawn opaque generation token stamped on statusline snapshots so
  // late writes from a dying CLI process cannot pollute or dedupe-block the
  // replacement generation.
  'BOTMUX_STATUSLINE_GEN',
  // Path to a one-shot 0600 Codex App control bootstrap. Only the path reaches
  // the pane; the runner consumes+unlinks the file before app-server starts.
  'BOTMUX_CODEX_APP_CONTROL_BOOTSTRAP',
  // Trigger-user CLI identity. The pane inherits PATH from the user's rcfile,
  // NOT from childEnv, so the worker's PATH prepend never reaches it — these
  // these are how the wrapper dirs get back in front, via the login-shell shim
  // (ZDOTDIR/BASH_ENV) that re-prepends BOTMUX_IDENTITY_BIN and
  // BOTMUX_WRAPPER_BIN after path_helper.
  // Without them on this allowlist the whole feature is inert in a tmux pane:
  // every governed call silently resolves the real tool and runs as the machine
  // account.
  'BOTMUX_IDENTITY_BIN',
  'BOTMUX_IDENTITY_ORIG_SHELL',
  'BOTMUX_WRAPPER_BIN',
  'BOTMUX_LARK_TOOL_BINDING',
  'ZDOTDIR',
  'BASH_ENV',
  // Git attribution for the acting person. Same reason: askpass and the
  // per-host credential config are set on childEnv, which a tmux pane does not
  // inherit, so a push would carry the machine's identity instead.
  'GIT_ASKPASS',
  'GIT_CONFIG_COUNT',
  // Hermes profile roots must match the worker-side transcript reader.
  'HERMES_HOME',
  'HERMES_BOTMUX_SOURCE_HOME',
  'HERMES_BOTMUX_PROFILES_ROOT',
  // Per-bot isolated data roots for Claude/Codex.
  'CLAUDE_CONFIG_DIR',
  'CODEX_HOME',
  'BOTMUX_CODEX_INSTANCE_BINDING',
  // CLI-specific non-interactive/resume startup controls.
  'CLAUDE_CODE_RESUME_TOKEN_THRESHOLD',
  'CJADK_INTERACTIVE',
  // ebsd service mode receives only endpoint/identity metadata and paths to
  // host-managed credential files. Credential contents never enter this env.
  'EBSD_BOTMUX_DIAG_ENDPOINT',
  'EBSD_BOTMUX_DIAG_TOKEN_FILE',
  'EBSD_BOTMUX_BYTECLOUD_ACCESS_KEY_FILE',
  'EBSD_BOTMUX_BYTECLOUD_SECRET_KEY_FILE',
  'EBSD_BOTMUX_SUBJECT',
  'EBSD_BOTMUX_REPOSITORY_ROOT',
  'EBSD_NO_UPDATE_CHECK',
  // Doubao's npm launcher otherwise blocks every interactive start on
  // `Update now? [Y/N]` while a newer version exists. Set by the doubao
  // adapter's spawnEnv; without this entry only the pty backend honours it.
  'DOUBAO_CLI_NO_UPDATE_CHECK',
  // Kimi Code: emit OSC 7501 turn state inside a tmux pane (it skips the
  // support probe there). Set by the kimi adapter's spawnEnv.
  'PI_PROGRAM_STATUS',
  // Antigravity capability hint for the public-progress-to-card path. Set by
  // the worker's spawnEnv only when the card feature is live; without this
  // entry the default tmux/zellij backend drops it and the hint never reaches
  // the pane. Non-secret and per-spawn, so it needs no turn-marker entry.
  'BOTMUX_ANTIGRAVITY_COMMENTARY_SUPPORTED',
] as const;

/**
 * Session-only botmux identity and capabilities of the process that invoked a
 * pm2 mutation. A `botmux restart` issued from inside a bot session carries
 * that session's routing identity and capabilities; persisted by pm2 into the
 * fleet, every daemon then carries a stale foreign turn identity, and a
 * plugin service started from the same env would misroute its own
 * `botmux send` to a long-dead thread.
 *
 * This is a DELIBERATELY hand-maintained list. It is NOT derived from
 * BOTMUX_INJECTED_ENV_KEYS: that list is the tmux/pane TRANSPORT whitelist
 * and mixes session-only keys with ambient/daemon config that merely needs
 * pane delivery (CLAUDE_CODE_RESUME_TOKEN_THRESHOLD is ambient-only — worker
 * reads it from its own process.env and per-bot env REJECTS it, so a boot
 * scrub would silently kill the user's setting; HERMES_HOME and the two
 * HERMES_BOTMUX_* roots are ambient install-location config nothing in
 * botmux ever sets, same contract as GROK_HOME; BOTS_CONFIG /
 * SESSION_DATA_DIR / BOTMUX_LARK_LIST_BOTS_API_* are documented ambient or
 * ecosystem-block config). The reverse also holds: session/sandbox routing
 * keys the pane transport never carries (BOTMUX_SEND_RELAY) still need
 * scrubbing here. Every entry below is
 * session-scoped BY CONSTRUCTION: the daemon/worker computes and injects it
 * per session AFTER every boundary scrub, and no ambient/env-file channel for
 * it exists.
 */
export const SESSION_TURN_MARKER_ENV_KEYS = [
  // "Runs inside botmux" pane marker; pane wrapper injects it per session.
  'BOTMUX',
  // Turn/session routing identity (worker-injected per pane/turn).
  'BOTMUX_SESSION_ID',
  'BOTMUX_CHAT_ID',
  'BOTMUX_CHAT_TYPE',
  'BOTMUX_ONCALL_TRACE_DIR',
  ONCALL_BYTEDCLI_TRACE_BIN_ENV,
  'BOTMUX_ROOT_MESSAGE_ID',
  'BOTMUX_TURN_ID',
  'BOTMUX_DISPATCH_ATTEMPT',
  // thread|chat scope, computed per session from rootMessageId (worker.ts).
  'BOTMUX_SESSION_SCOPE',
  // Daemon-authenticated session owner, both channels (applySessionOwnerEnv).
  'BOTMUX_OWNER_OPEN_ID',
  '__OWNER_OPEN_ID',
  // Unguessable pane/profile authority channel (daemon-rotated capability).
  'BOTMUX_ORIGIN_CHANNEL_ID',
  // Sandbox send-relay directory — a per-session capability path — and the
  // credential-only "relay serves `send` only" scope marker that rides with it.
  'BOTMUX_SEND_RELAY',
  'BOTMUX_SEND_RELAY_SCOPE',
  // Session-scoped MCP gateway capability + fail-closed marker + frozen entry.
  'BOTMUX_MCP_GATEWAY_SOCKET',
  'BOTMUX_MCP_GATEWAY_REQUIRED',
  'BOTMUX_MCP_GATEWAY_INSTALL_ENTRY',
  // Per-launch AtomCode ACP dynamic MCP config JSON (may carry HTTP Bearer
  // tokens/headers); synthesized by the worker per spawn, never ambient config.
  'BOTMUX_ATOMCODE_MCP_SERVERS_JSON',
  // Per-launch runtime binding id that proves which CLI runtime is signalling.
  'BOTMUX_RUNTIME_BINDING_ID',
  // Per-session tag selection snapshot JSON (applySessionTagPathEnv).
  'BOTMUX_SESSION_TAG_PATH',
  'BOTMUX_PLUGIN_CARD_ACTION_CAPABILITIES',
  // Owning daemon's per-boot IPC port; the daemon self-sets the real value at
  // boot (daemon.ts), so an inherited copy is always a stale foreign port.
  'BOTMUX_DAEMON_IPC_PORT',
  // A new process boundary must never reuse another workflow launch's hook channel.
  'BOTMUX_SESSION_READY_SIGNAL_FILE',
  'BOTMUX_SESSION_READY_SIGNAL_NONCE',
  // Per-session read-isolation / apiOnly / sandbox verdicts (worker-owned).
  'BOTMUX_READ_ISOLATION',
  'BOTMUX_READ_ISOLATED',
  'BOTMUX_LARK_HOSTED',
  'BOTMUX_API_ONLY',
  'IS_SANDBOX',
  // Per-session display footer resolved from bots.json (never env-configured).
  'BOTMUX_BRAND_LABEL',
  // Per-bot usage display & quota visibility, resolved per session;
  // env is never a config input for them.
  'BOTMUX_USAGE_DISPLAY',
  'BOTMUX_SHOW_USAGE_QUOTA',
  'BOTMUX_COST_DISPLAY',
  // Host-resolved pricing overrides (custom usdCny / model prices) as JSON, so
  // sandboxed offline sends render the same amount as the host card.
  'BOTMUX_CARD_PRICING',
  'BOTMUX_REPLY_FOOTER',
  // Per-bot local-address policy, from the worker's init snapshot per session.
  'BOTMUX_HIDE_LOCAL_ADDRESSES',
  // Per-session replyDelivery, from the worker's init snapshot per spawn.
  'BOTMUX_REPLY_DELIVERY',
  // Spawn-time normalized reply style; unset/scrub at every session boundary to
  // avoid cross-bot guide/card drift through a shared persistent backend.
  'BOTMUX_REPLY_STYLE',
  // Compiled Wiki read-only root & L1 index path; resolved per session from bot/global config.
  'BOTMUX_WIKI_ROOT',
  'BOTMUX_WIKI_INDEX',
  // One-shot per-session artifacts and launch values.
  'BOTMUX_PI_INITIAL_PROMPT_FILE',
  'BOTMUX_PI_RESUME_FALLBACK_THINKING',
  // Per-session appended system prompt text/file synthesized by the worker/adapter.
  'BOTMUX_APPEND_SYSTEM_PROMPT',
  'BOTMUX_APPEND_SYSTEM_PROMPT_FILE',
  'BOTMUX_CODEX_APP_CONTROL_BOOTSTRAP',
  // Per-session Codex/tmux/hc instance binding id (reattach & orphan-reaper correlation).
  'BOTMUX_CODEX_INSTANCE_BINDING',
  // Ready-gate hook command, sessionReadyHookCommand() per session.
  'BOTMUX_READY_COMMAND',
  // Turn-idle report command, turnIdleHookCommand() per session. Same contract
  // as BOTMUX_READY_COMMAND: a stale inherited copy would make a pane report
  // against another session's turn, so it is scrubbed at every boundary.
  'BOTMUX_TURN_IDLE_COMMAND',
  // Per-Pi-process native session_start proof nonce: injected past config env,
  // scrubbed for every other CLI and at each session boundary. A stale copy
  // would let another pane's startup proof release this spawn's first prompt.
  'BOTMUX_PI_SUBMIT_READY_NONCE',
  // Per-Pi-process active-session state file path written on `session_start`
  // (startup, /new, /resume, /fork, /clone, /import) so the worker follows
  // in-process transcript rotations cleanly across backends and sandboxes.
  'BOTMUX_PI_SESSION_STATE_FILE',
  // Shadowed user statusLine command, resolved per session from the spawn cwd
  // + user settings (worker.ts); an inherited copy points at another project.
  'BOTMUX_STATUSLINE_CHAIN',
  // Per-CLI-spawn statusline generation token; an inherited copy belongs to
  // another CLI process generation and must be scrubbed at session boundaries.
  'BOTMUX_STATUSLINE_GEN',
  // Per-app value pinned by the ecosystemConfig env block; an inherited copy
  // is untrusted (the daemon resolves its bot via BOTMUX_BOT_INDEX).
  'BOTMUX_LARK_APP_ID',
  // cjadk wrapper-branch knob, set/deleted per spawn by the worker.
  'CJADK_INTERACTIVE',
  // Workflow node session marker (workflows/session-kind.ts), set per
  // session by the worker. An inherited copy (e.g. `botmux restart` issued
  // from a node session) would silently strip the workflow hint and skills
  // from every ordinary session the daemon then starts.
  'BOTMUX_WORKFLOW_NODE_SESSION',
] as const;

/**
 * Matches a git config value that points at Trae CLI's managed
 * commit-attribution hook directory. Exported so the tmux server-global repair
 * can tell, from the rendered table alone, whether a byte-exact re-read is
 * worth its extra round-trips.
 */
export const TRAE_GIT_ATTRIBUTION_PATH_RE = /(?:^|[\\/])\.trae[\\/]cli[\\/]hooks[\\/]commit-attribution(?:[\\/]|$)/i;
const TRAE_GIT_ATTRIBUTION_ENV_PREFIX = 'TRAE_GIT_ATTRIBUTION_';

export interface TraeGitAttributionScrubResult {
  changedKeys: string[];
  warnings: string[];
}

interface ShellToken {
  raw: string;
  decoded: string;
}

/**
 * Split Git's legacy GIT_CONFIG_PARAMETERS shell-quoted token stream while
 * retaining each token's original spelling. Git accepts both
 * `'core.hooksPath=/path'` and `'core.hookspath'='/path'`; decoding adjacent
 * quoted fragments lets the matcher handle both without rewriting unrelated
 * entries. A malformed stream returns null so callers can preserve it intact.
 */
function splitShellTokens(raw: string): ShellToken[] | null {
  const tokens: ShellToken[] = [];
  let i = 0;
  while (i < raw.length) {
    while (i < raw.length && /\s/.test(raw[i]!)) i++;
    if (i >= raw.length) break;
    const start = i;
    let decoded = '';
    while (i < raw.length && !/\s/.test(raw[i]!)) {
      const ch = raw[i]!;
      if (ch === "'") {
        const end = raw.indexOf("'", i + 1);
        if (end < 0) return null;
        decoded += raw.slice(i + 1, end);
        i = end + 1;
        continue;
      }
      if (ch === '"') {
        i++;
        let closed = false;
        while (i < raw.length) {
          const inner = raw[i]!;
          if (inner === '"') {
            i++;
            closed = true;
            break;
          }
          if (inner === '\\') {
            i++;
            if (i >= raw.length) return null;
            decoded += raw[i]!;
            i++;
            continue;
          }
          decoded += inner;
          i++;
        }
        if (!closed) return null;
        continue;
      }
      if (ch === '\\') {
        i++;
        if (i >= raw.length) return null;
        decoded += raw[i]!;
        i++;
        continue;
      }
      decoded += ch;
      i++;
    }
    tokens.push({ raw: raw.slice(start, i), decoded });
  }
  return tokens;
}

function isTraeGitAttributionConfig(key: string | undefined, value: string | undefined): boolean {
  return key?.toLowerCase() === 'core.hookspath'
    && typeof value === 'string'
    && TRAE_GIT_ATTRIBUTION_PATH_RE.test(value);
}

function stillReferencesTraeGitAttribution(env: NodeJS.ProcessEnv): boolean {
  for (const key of Object.keys(env)) {
    const match = /^GIT_CONFIG_KEY_(\d+)$/.exec(key);
    if (!match) continue;
    if (isTraeGitAttributionConfig(env[key], env[`GIT_CONFIG_VALUE_${match[1]}`])) return true;
  }
  const parameters = env.GIT_CONFIG_PARAMETERS;
  if (parameters === undefined) return false;
  const tokens = splitShellTokens(parameters);
  if (!tokens) {
    // Malformed input is preserved. Be conservative and keep its matching
    // helper contract whole when the raw text still names this hook family.
    return /core\.hookspath/i.test(parameters) && TRAE_GIT_ATTRIBUTION_PATH_RE.test(parameters);
  }
  return tokens.some(token => {
    const separator = token.decoded.indexOf('=');
    return separator >= 0 && isTraeGitAttributionConfig(
      token.decoded.slice(0, separator),
      token.decoded.slice(separator + 1),
    );
  });
}

/**
 * Remove only Trae CLI's process-scoped git-attribution injection.
 *
 * Starting/restarting Botmux from inside Trae can otherwise bake a managed
 * `core.hooksPath` into the supervisor, every daemon and every CLI child. The
 * spawned CLI does not inherit the matching helper contract, so Git's
 * reference-transaction hook exits 127 and ordinary branch/worktree updates
 * fail with `fatal: ref updates aborted by hook`.
 *
 * User-owned Git config is preserved: numbered slots are filtered and
 * reindexed only when their shape is complete, and GIT_CONFIG_PARAMETERS keeps
 * every unmatched raw token. Malformed numbered input is left untouched and
 * reported instead of being guessed at.
 */
export function scrubTraeGitAttributionEnv(
  env: NodeJS.ProcessEnv,
  warn: (message: string) => void = message => console.warn(message),
): TraeGitAttributionScrubResult {
  const before = { ...env };
  const warnings: string[] = [];
  const report = (message: string) => {
    warnings.push(message);
    warn(message);
  };

  const countRaw = env.GIT_CONFIG_COUNT;
  if (countRaw !== undefined) {
    if (!/^\d+$/.test(countRaw)) {
      report(`[git-env] preserving malformed GIT_CONFIG_COUNT=${JSON.stringify(countRaw)}`);
    } else {
      const count = Number(countRaw);
      if (!Number.isSafeInteger(count) || count > 10_000) {
        report(`[git-env] preserving out-of-range GIT_CONFIG_COUNT=${JSON.stringify(countRaw)}`);
      } else {
        const slots: Array<{ key: string; value: string }> = [];
        let complete = true;
        for (let index = 0; index < count; index++) {
          const key = env[`GIT_CONFIG_KEY_${index}`];
          const value = env[`GIT_CONFIG_VALUE_${index}`];
          if (key === undefined || value === undefined) {
            complete = false;
            break;
          }
          slots.push({ key, value });
        }
        if (!complete) {
          report(`[git-env] preserving discontinuous GIT_CONFIG_* slots for count=${count}`);
        } else if (slots.some(slot => isTraeGitAttributionConfig(slot.key, slot.value))) {
          const retained = slots.filter(slot => !isTraeGitAttributionConfig(slot.key, slot.value));
          for (const key of Object.keys(env)) {
            if (/^GIT_CONFIG_(?:KEY|VALUE)_\d+$/.test(key)) delete env[key];
          }
          env.GIT_CONFIG_COUNT = String(retained.length);
          retained.forEach((slot, index) => {
            env[`GIT_CONFIG_KEY_${index}`] = slot.key;
            env[`GIT_CONFIG_VALUE_${index}`] = slot.value;
          });
        }
      }
    }
  }

  const parameters = env.GIT_CONFIG_PARAMETERS;
  if (parameters !== undefined) {
    const tokens = splitShellTokens(parameters);
    if (!tokens) {
      report('[git-env] preserving malformed GIT_CONFIG_PARAMETERS');
    } else {
      const retained = tokens.filter(token => {
        const separator = token.decoded.indexOf('=');
        if (separator < 0) return true;
        return !isTraeGitAttributionConfig(
          token.decoded.slice(0, separator),
          token.decoded.slice(separator + 1),
        );
      });
      if (retained.length !== tokens.length) {
        if (retained.length > 0) env.GIT_CONFIG_PARAMETERS = retained.map(token => token.raw).join(' ');
        else delete env.GIT_CONFIG_PARAMETERS;
      }
    }
  }

  // Do not leave a half-contract behind. If malformed/discontinuous Git input
  // forced us to preserve a Trae hooksPath, preserve its helper variables too;
  // otherwise the reference-transaction wrapper would remain selected but lose
  // the helper it needs and deterministically abort every ref update. Clean the
  // helper family only after all recognizable Trae hook references are gone.
  if (!stillReferencesTraeGitAttribution(env)) {
    for (const key of Object.keys(env)) {
      if (key.startsWith(TRAE_GIT_ATTRIBUTION_ENV_PREFIX)) delete env[key];
    }
  }

  const changedKeys = [...new Set([...Object.keys(before), ...Object.keys(env)])]
    .filter(key => before[key] !== env[key])
    .sort();
  return { changedKeys, warnings };
}

/** Delete inherited session-only identity/capabilities from `env` in place. */
export function scrubSessionTurnMarkerEnv(env: NodeJS.ProcessEnv): void {
  scrubTraeGitAttributionEnv(env);
  scrubCliIdentityEnv(env);
  // Boot entrypoints call scrubSessionTurnMarkerEnv BEFORE scrubSessionCliHomeEnv;
  // clear any pane-inherited ATOMCODE_HOME before deleting BOTMUX / BOTMUX_SESSION_ID
  // so `botmux restart` from inside a bot session cannot poison the fleet.
  if (env.BOTMUX === '1' || env.BOTMUX_SESSION_ID) {
    delete env.ATOMCODE_HOME;
    // Qoder has the same restart-from-a-pane boundary. This must happen BEFORE
    // the trusted ~/.botmux/.env load: dotenv does not overwrite existing keys.
    delete env.QODER_CONFIG_DIR;
  }
  const traceBin = env[ONCALL_BYTEDCLI_TRACE_BIN_ENV];
  if (traceBin && env.PATH) {
    env.PATH = env.PATH.split(process.platform === 'win32' ? ';' : ':')
      .filter(part => part !== traceBin).join(process.platform === 'win32' ? ';' : ':');
  }
  for (const key of SESSION_TURN_MARKER_ENV_KEYS) delete env[key];
}

/** Session wrappers must never intercept the provider that provisions them. */
export function isCliIdentityPath(value: string | undefined): boolean {
  return !!value && /(?:^|[\\/])cli-identity[\\/][^\\/]+\.bin(?:[\\/]|$)/.test(value);
}

/** The host shell behind an active per-session Bash shim, never another shim. */
export function cliIdentityOriginalShell(env: NodeJS.ProcessEnv): string | undefined {
  if (!isCliIdentityPath(env.SHELL)) return undefined;
  const original = env.BOTMUX_IDENTITY_ORIG_SHELL?.trim();
  return original && !isCliIdentityPath(original) ? original : undefined;
}

/** Add the real shell to sandbox exec grants only when its shim is active. */
export function execEntriesWithCliIdentityShell(
  entries: readonly string[],
  env: NodeJS.ProcessEnv,
): string[] {
  const original = cliIdentityOriginalShell(env);
  return original ? [...entries, original] : [...entries];
}

export function scrubCliIdentityEnv(env: NodeJS.ProcessEnv): void {
  delete env.BOTMUX_LARK_TOOL_BINDING;
  const bin = env.BOTMUX_IDENTITY_BIN?.replace(/[\\/]+$/, '');
  const managed = (value: string | undefined): boolean => !!value && (
    isCliIdentityPath(value) || !!bin && (value === bin || value.startsWith(`${bin}/`) || value.startsWith(`${bin}\\`))
  );
  if (env.PATH !== undefined) {
    const delimiter = process.platform === 'win32' ? ';' : ':';
    env.PATH = env.PATH.split(delimiter).filter(p => !managed(p.replace(/[\\/]+$/, ''))).join(delimiter);
  }
  if (managed(env.GIT_ASKPASS)) {
    // These entries are emitted together by gitIdentityConfigEnv for the turn.
    for (const key of Object.keys(env)) {
      if (key === 'GIT_CONFIG_COUNT' || GIT_CONFIG_PAIR_ENV_KEY.test(key)) delete env[key];
    }
  }
  for (const key of ['ZDOTDIR', 'BASH_ENV', 'GIT_ASKPASS']) {
    if (managed(env[key])) delete env[key];
  }
  if (managed(env.SHELL)) {
    const origShell = env.BOTMUX_IDENTITY_ORIG_SHELL?.trim();
    if (origShell && !managed(origShell)) env.SHELL = origShell;
    else delete env.SHELL;
  }
  for (const key of Object.keys(env)) {
    if (key.startsWith('BOTMUX_IDENTITY_')) delete env[key];
  }
  for (const key of [
    'BYTEDCLI_USER_CLOUD_JWT', 'BYTEDCLI_USER_CODE_JWT', 'BYTEDCLI_USER_CB_OAUTH_AT',
    'AIME_USER_CLOUD_JWT', 'AIME_USER_CODE_JWT',
    'FEISHU_USER_ACCESS_TOKEN',
    'LARKSUITE_CLI_USER_ACCESS_TOKEN',
    'LARKSUITE_CLI_TENANT_ACCESS_TOKEN',
  ]) delete env[key];
}

/** Proxy env vars that must reach the CLI child process so it can dial the
 *  upstream API on hosts without direct internet access. Forwarded explicitly
 *  by buildBotmuxEnvAssignments (tmux/tmux-pipe/zellij backends) and
 *  prepareDirectSandbox (bwrap --setenv); the pty backend inherits them via the
 *  full child env.
 *  Deliberately NOT in BOTMUX_INJECTED_ENV_KEYS: that list drives tmuxEnv()
 *  stripping and scrubTmuxServerGlobalEnv() cleanup — adding proxy keys there
 *  would delete the user's own tmux server proxy config. */
export const PROXY_ENV_KEYS = [
  'http_proxy', 'https_proxy', 'HTTP_PROXY', 'HTTPS_PROXY',
  'no_proxy', 'NO_PROXY', 'all_proxy', 'ALL_PROXY',
] as const;

/** CA-bundle vars. Same shape as {@link PROXY_ENV_KEYS} and excluded from
 *  BOTMUX_INJECTED_ENV_KEYS for the same reason: that list also drives the pane
 *  `unset` clause and scrubTmuxServerGlobalEnv(), so listing a standard,
 *  user-ownable variable there would DELETE the CA bundle a user configured for
 *  their own tmux server / rcfile — and it would do so for every CLI on every
 *  platform, not just the sandboxed Codex this exists for. Forwarded per pane by
 *  buildBotmuxEnvAssignments instead. */
export const CA_BUNDLE_ENV_KEYS = ['SSL_CERT_FILE'] as const;

/** Session-scoped scratch path. Forwarded per pane like proxy variables: it
 * must override shell/tmux ambient values, but must not delete a user's own
 * TMPDIR from a shared tmux server. */
export const SESSION_TEMP_ENV_KEYS = ['TMPDIR', 'TMP', 'TEMP'] as const;

/** Antigravity OSC 7501 knobs. Excluded from BOTMUX_INJECTED_ENV_KEYS so
 *  scrubTmuxServerGlobalEnv() and PANE_ENV_UNSET_CLAUSE never delete a user's
 *  own tmux-server or rcfile exports on agy < 1.5.10, ACP, or non-botmux panes.
 *  Stripped from the tmux client env so botmux never seeds them into a shared
 *  server global, and forwarded per pane by buildBotmuxEnvAssignments when set. */
export const ANTIGRAVITY_OSC7501_TRANSPORT_ENV_KEYS = [
  'AGY_CLI_OSC7501',
  'AGY_CLI_OSC7501_MESSAGES',
] as const;

/**
 * agy 1.5.30 unified OAuth file-storage force switch. Worker sets it per
 * isolated Linux session when a file credential is staged; forwarded per pane
 * (same boundary as the OSC keys) so it reaches tmux/tmux-pipe/zellij panes
 * without seeding a shared tmux server global or deleting a user's own export.
 */
export const ANTIGRAVITY_FILE_TOKEN_TRANSPORT_ENV_KEYS = [
  'AGY_CLI_FORCE_FILE_TOKEN_STORAGE',
] as const;

/** AtomCode data-root pointer. Excluded from BOTMUX_INJECTED_ENV_KEYS so
 *  scrubTmuxServerGlobalEnv() and PANE_ENV_UNSET_CLAUSE never delete a user's
 *  own tmux-server or rcfile ATOMCODE_HOME export. Stripped from the tmux
 *  client env so botmux never seeds an isolated per-bot ATOMCODE_HOME into a
 *  shared server global, and forwarded per pane by buildBotmuxEnvAssignments
 *  when set on childEnv. */
export const ATOMCODE_HOME_TRANSPORT_ENV_KEYS = ['ATOMCODE_HOME'] as const;

/** Qoder data-root pointer. Same transport boundary as ATOMCODE_HOME: strip the
 *  tmux CLIENT value so a per-bot isolated root cannot seed a shared server,
 *  then forward the computed value per pane. Deliberately excluded from
 *  BOTMUX_INJECTED_ENV_KEYS so user-owned server-global / rcfile values survive. */
export const QODER_CONFIG_DIR_TRANSPORT_ENV_KEYS = ['QODER_CONFIG_DIR'] as const;

/** Claude Code Advisor off for one session (the live-card choice, see
 *  services/claude-advisor-session.ts). Same transport boundary as
 *  QODER_CONFIG_DIR: kept out of a shared tmux server's global env (it would
 *  switch Advisor off in every later pane) and forwarded per pane when the
 *  worker set it. Excluded from BOTMUX_INJECTED_ENV_KEYS so a user's own
 *  server-global or rcfile export is never deleted. */
export const CLAUDE_ADVISOR_TRANSPORT_ENV_KEYS = ['CLAUDE_CODE_DISABLE_ADVISOR_TOOL'] as const;

const TMUX_CLIENT_STRIP_KEYS: ReadonlySet<string> = new Set([
  ...BOTMUX_INJECTED_ENV_KEYS,
  ...REDACTED_CHILD_ENV_KEYS,
  // Strip proxy vars from the tmux CLIENT env so botmux doesn't seed the
  // shared server's global env with daemon-side proxy (which may contain
  // embedded credentials) and leak it to the user's own interactive panes.
  // Deliberately NOT in TMUX_SERVER_GLOBAL_SCRUB_KEYS: we must not delete
  // proxy config the user set on their own tmux server. Per-pane injection
  // via buildBotmuxEnvAssignments reads opts.env directly, so it's unaffected
  // by this client-side strip.
  ...PROXY_ENV_KEYS,
  // Same reasoning as the proxy keys: keep a daemon-side CA bundle out of the
  // shared server's global env, but never delete one the user set there.
  ...CA_BUNDLE_ENV_KEYS,
  // Keep the daemon/session scratch path out of a newly-created shared tmux
  // server. Each botmux pane receives its own values via env(1) instead.
  ...SESSION_TEMP_ENV_KEYS,
  // Keep botmux's per-pane Antigravity OSC 7501 settings out of a shared tmux
  // server's global env without scrubbing user-owned server or rcfile values.
  ...ANTIGRAVITY_OSC7501_TRANSPORT_ENV_KEYS,
  // Same per-pane boundary for the agy 1.5.30 unified file-storage switch.
  ...ANTIGRAVITY_FILE_TOKEN_TRANSPORT_ENV_KEYS,
  // Keep per-bot isolated ATOMCODE_HOME out of a shared tmux server's global
  // env without scrubbing user-owned server or rcfile values.
  ...ATOMCODE_HOME_TRANSPORT_ENV_KEYS,
  // Qoder has the same operator-ambient contract as AtomCode.
  ...QODER_CONFIG_DIR_TRANSPORT_ENV_KEYS,
  // Per-session Advisor off: same contract as the data-root pointers above.
  ...CLAUDE_ADVISOR_TRANSPORT_ENV_KEYS,
]);

const TMUX_SERVER_GLOBAL_SCRUB_KEYS: ReadonlySet<string> = new Set([
  ...BOTMUX_INJECTED_ENV_KEYS,
  'LARK_APP_ID',
  'LARK_APP_SECRET',
  // Claude session markers are stale by definition in a server's GLOBAL env
  // table (they can only have been seeded by whatever process booted the
  // server), so unlike user-wide GitHub tokens they are safe to repair out of
  // an already-running server — this is what heals a fleet whose tmux server
  // was born from a poisoned daemon without waiting for the server to die.
  ...CLAUDE_SESSION_MARKER_ENV_KEYS,
  'CODEX_THREAD_ID',
]);

/**
 * Plain pattern source (no anchors) for the numbered git config transport
 * pairs `GIT_CONFIG_KEY_<n>` / `GIT_CONFIG_VALUE_<n>`. Shared, in this one
 * string, by the JS predicate below AND the pane wrapper's `sed -E` snippet:
 * never slice a RegExp.source into shell code (a changed flag/anchor there
 * would fail silently in the shell).
 */
export const GIT_CONFIG_PAIR_ENV_SHELL_PATTERN = 'GIT_CONFIG_(KEY|VALUE)_[0-9]+';

/** Numbered git config pair names carried in the environment. */
export const GIT_CONFIG_PAIR_ENV_KEY = new RegExp(`^${GIT_CONFIG_PAIR_ENV_SHELL_PATTERN}$`);

/**
 * True for any env key botmux must keep out of the tmux CLIENT env it hands to
 * the `tmux` binary. This is stricter than server-global scrub: besides
 * botmux-owned routing/profile vars, we also strip daemon-side GitHub tokens
 * and any numbered git config pairs so a botmux-started tmux server never
 * seeds them into its shared global env.
 */
export function isBotmuxManagedTmuxEnvKey(key: string): boolean {
  return key.startsWith('BOTMUX') || TMUX_CLIENT_STRIP_KEYS.has(key) || GIT_CONFIG_PAIR_ENV_KEY.test(key);
}

/**
 * True for env keys botmux is allowed to repair out of an already-running tmux
 * SERVER global environment. This intentionally excludes user-wide GitHub
 * tokens: botmux panes must `unset` them locally, but daemon startup must not
 * rewrite a shared tmux server's general-purpose env table.
 *
 * The numbered git config pairs are deliberately NOT matched here: a shared
 * server the user owns can legitimately hold their own `GIT_CONFIG_KEY_<n>`.
 * Deleting those would rewrite the user's server env the same way the
 * user-wide token carve-out forbids. Panes strip the pairs locally instead
 * (see the pane wrapper unset clause), and the per-pane env(1) prefix
 * re-publishes only the turn-authored pair set.
 */
export function isBotmuxManagedTmuxServerGlobalEnvKey(key: string): boolean {
  return key.startsWith('BOTMUX') || TMUX_SERVER_GLOBAL_SCRUB_KEYS.has(key);
}

/**
 * Build the base environment for a spawned CLI child: copy the worker's env
 * and REMOVE the keys in REDACTED_CHILD_ENV_KEYS.
 *
 * Why `delete` and not `{ ...env, KEY: undefined }`: terminal spawn env values
 * must stay strings; some spawn paths stringify `undefined` instead of omitting
 * the key. Only deleting the key truly unsets it.
 *
 * NOTE: this covers the PTY path and the tmux *client* env. The tmux *server*
 * global-env vector is closed separately by the wrapper's `unset` — see the
 * comment on REDACTED_CHILD_ENV_KEYS.
 *
 * Returns a fresh object; the input env is not mutated.
 */
export function redactChildEnv(
  base: NodeJS.ProcessEnv,
  additionalKeys: readonly string[] = [],
): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...base };
  for (const key of REDACTED_CHILD_ENV_KEYS) delete env[key];
  for (const key of additionalKeys) delete env[key];
  // The customization store a native gateway hands its core is for prompt
  // rendering, which only the core and its workers do; no CLI child reads it
  // (it lacks the native mark the reader requires). Deleted here rather than
  // listed above: that list is also every tmux pane's `unset` line, and panes
  // never receive it anyway (the tmux client env drops every BOTMUX_* key).
  delete env.BOTMUX_CORE_CUSTOMIZATION_DIR;
  // The credential a native gateway shares with its core
  // (core/native-gateway-credential.ts NATIVE_GATEWAY_CORE_CREDENTIAL_ENV). The
  // core entry already removed it from its environment before any child
  // existed; deleted here too, for the same reason and in the same way as the
  // key above, so no CLI child can ever carry it.
  delete env.BOTMUX_NATIVE_GATEWAY_CORE_CREDENTIAL;
  // Defense in depth for direct/PTY children and one-shot helpers. Long-lived
  // Botmux boundaries scrub this earlier, but old or externally launched
  // workers must not be able to pass the broken Trae hook contract onward.
  scrubTraeGitAttributionEnv(env, () => {});
  // Minimum-exposure sweep for the Dashboard-only H5 login family: the named
  // keys above are already gone, this also catches any BOTMUX_DASHBOARD_FEISHU_H5_*
  // knob added later. No CLI child ever consumes one, so a prefix-wide strip
  // cannot break a supported configuration channel. Same implementation as the
  // daemon-boot / detached-restart strip so the two layers cannot drift.
  stripDashboardH5Env(env);
  stripPeerForwardEnv(env);
  // Belt-and-braces sweep for dynamic linker preload/injection env vars: named
  // keys above are already deleted, and this also catches every DYLD_* variant.
  stripDynamicLoaderEnv(env);
  return env;
}

/**
 * Scrub the env handed to an EXTERNAL long-lived child — a process that is not
 * botmux's own code and therefore will not scrub itself.
 *
 * WHY THIS EXISTS SEPARATELY FROM THE BOOT SCRUBS: a bot daemon and the
 * dashboard strip these families in their OWN entrypoints (index-daemon.ts /
 * index-dashboard.ts). That works because they are our code. A plugin service is
 * an arbitrary third-party program: it inherits whatever we hand it and will
 * never delete a key on our behalf, so the strip has to happen on OUR side,
 * before the spawn.
 *
 * The set is deliberately IDENTICAL to what the pm2 path scrubbed
 * (`scrubPm2CallerEnv`), because this replaces that path — a migration must not
 * quietly reduce protection. Every family below has a measured fleet-wide
 * failure mode; see each key list for the specifics:
 *
 *   • SESSION_CLI_HOME_ENV_KEYS      one bot reading/writing a sibling's CLI home
 *   • CLAUDE_SESSION_MARKER_ENV_KEYS transcript saving flipped off fleet-wide
 *   • WORKFLOW_WORKER_ENV_KEYS       ordinary chats running in workflow mode
 *   • dashboard H5 family            the app secret persisted into child state
 *   • INVOKER_TERMINAL_ENV_KEYS      every PTY on the machine turned colorless
 *   • SESSION_TURN_MARKER_ENV_KEYS   a long-lived proc carrying one turn's identity
 *
 * The graceful-exit sentinel is stripped for the same reason the pm2 path did it
 * (stripPm2GracefulExitMarker, called by pm2Env before this scrub): it is the
 * private handshake by which OUR OWN two managed cores report a clean shutdown as
 * exit 90 instead of 0. resolveFleetDaemonEnv pins it for every supervised member,
 * so without this an external command inherits it and any foreground `botmux` it
 * launches would exit 90 on a clean stop — read back as a crash. An external
 * member must never be told that 90 means "clean". (Stripping it here does NOT by
 * itself stop the supervisor from reading a plain exit(90) as graceful; that is a
 * separate decision in fleet-supervisor-policy's decideOnExit, which never looks
 * at env. Both are required, which is why isGracefulExit is member-shape aware.)
 *
 * TERM is re-pinned rather than deleted, matching the pm2 path: deleting it
 * makes a child's supports-color detection fail and render colorless, which is
 * the same end state the invoker-terminal scrub exists to prevent.
 *
 * Mutates `env` in place.
 */
export function scrubExternalMemberEnv(env: NodeJS.ProcessEnv): void {
  scrubSessionCliHomeEnv(env);
  scrubClaudeSessionMarkerEnv(env);
  scrubWorkflowWorkerEnv(env);
  stripDashboardH5Env(env);
  stripPeerForwardEnv(env);
  stripDynamicLoaderEnv(env);
  scrubInvokerTerminalEnv(env);
  scrubSessionTurnMarkerEnv(env);
  // String literal, not an import: this module is deliberately dependency-free
  // (see REDACTED_CHILD_ENV_KEYS, which spells the same key out for the same
  // reason). A drift-guard test pins it to PM2_GRACEFUL_EXIT_CODE_ENV.
  delete env.BOTMUX_PM2_GRACEFUL_EXIT_CODE;
  env.TERM = 'xterm-256color';
}

/** Strict ByteCloud session boundary, applied after config/model env merges.
 * Keep unrelated model and Lark channels. Never accept SDK store, token, actor,
 * loader or git credential overrides from a caller. */
export function scrubBytedcliBrokerEnv(env: NodeJS.ProcessEnv, preserveManagedGit = false): void {
  for (const key of Object.keys(env)) {
    if ((!preserveManagedGit && /^(GIT_ASKPASS|GIT_CONFIG_COUNT|GIT_CONFIG_KEY_\d+|GIT_CONFIG_VALUE_\d+)$/.test(key))
      || /^(BYTEDCLI_|BYTECLOUD_|CODEBASE_|BITSCLI_|BITS_|AIME_|AILY_|BOTMUX_IDENTITY_CLOUD_JWT_|BOTMUX_MEEGO_)/i.test(key)
      || /^(?:DYLD_|LD_)/.test(key)
      || ['BOTMUX_AS', 'NODE_OPTIONS', 'NODE_PATH', 'BUN_OPTIONS', 'GLIBC_TUNABLES',
        'CLOUD_JWT', 'CODE_JWT', 'SSH_AUTH_SOCK', 'SSH_AGENT_PID', 'GIT_CONFIG_GLOBAL', 'GIT_CONFIG_SYSTEM', 'GIT_SSH', 'GIT_SSH_COMMAND', 'GIT_CONFIG_PARAMETERS',
        'BOTS_CONFIG', 'XDG_CONFIG_HOME', 'XDG_DATA_HOME', 'MEEGO_HOME', 'MEEGO_TOKEN'].includes(key)) delete env[key];
  }
}

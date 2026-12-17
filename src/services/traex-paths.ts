import { homedir } from 'node:os';
import { lstatSync } from 'node:fs';
import { join } from 'node:path';
import { buildSessionChildEnv, type EnvPolicy } from '../core/env-policy.js';
import { expandHomePath as expandHome } from '../utils/working-dir.js';

/** TRAE CLI (traex / traecli) stores config, state DB, sessions, and skills
 *  under TRAE_HOME when set; otherwise it defaults to ~/.trae. Keep this
 *  dynamic so tests and child processes that set TRAE_HOME after module load
 *  still resolve correctly. */
export function traeHome(): string {
  return traeHomeFor(process.env);
}

/** TRAE_HOME as `env` resolves it. A per-bot `env.TRAE_HOME` reaches only the
 *  CLI child, not the worker's own process.env, so anything computed FOR the
 *  child (its sandbox binds) must use the child's env, not traeHome(). */
export function traeHomeFor(env: NodeJS.ProcessEnv): string {
  const configured = env.TRAE_HOME?.trim();
  return configured ? expandHome(configured) : join(homedir(), '.trae');
}

/**
 * A per-bot TRAE_HOME reaches only the CLI child, never the worker's own
 * process.env. The worker's readers (state DB / history.jsonl / rollouts /
 * Gateway config, all via traeHome()) must read the root the CLI writes, or
 * submit confirmation and resume lookup look in ~/.trae while the CLI works
 * elsewhere (and the sandbox binds the wrong root). Re-derived from the boot
 * value on every call so a removed override does not stick; with no per-bot
 * value the result is exactly the inherited TRAE_HOME. Adopted panes are left
 * alone: that process was not started with this bot's env. Other CLIs: untouched.
 *
 * The value MUST be composed exactly like the CLI child's env
 * (`buildSessionChildEnv(workerEnv, envPolicy, envUnset)` then the per-bot
 * overlay last): the worker fork already applied the strict policy
 * (buildBotWorkerEnv has no unset parameter), so `envUnset` only bites at
 * THIS boundary, and a blank per-bot value must win over the boot value just
 * like it does in the child (traeHomeFor trims a blank to the default root).
 */
export function pinWorkerTraeHome(env: NodeJS.ProcessEnv, opts: {
  cliId: string;
  adoptMode: boolean;
  perBotEnv: Record<string, string>;
  bootTraeHome: string | undefined;
  envPolicy?: EnvPolicy;
  envUnset?: readonly string[];
}): void {
  if (opts.adoptMode || (opts.cliId !== 'traex' && opts.cliId !== 'coco')) return;
  const bootView: NodeJS.ProcessEnv = opts.bootTraeHome === undefined ? {} : { TRAE_HOME: opts.bootTraeHome };
  const value = {
    ...buildSessionChildEnv(bootView, opts.envPolicy, opts.envUnset),
    ...opts.perBotEnv,
  }.TRAE_HOME?.trim();
  if (value) env.TRAE_HOME = value;
  else delete env.TRAE_HOME;
}

/**
 * The TRAE home the CLI CHILD will actually use, composed exactly like the
 * child's env:
 *
 *   base (worker env) → session envUnset / strict policy → per-bot env → mojo env
 *
 * Callers that inspect per-session TRAE state must use this composed home.
 * Reading `process.env.TRAE_HOME` (or `homedir()`) is wrong in two ways: an `envUnset`
 * entry can remove the variable (the CLI then falls back to `$HOME/.trae`), and
 * a per-bot `env.TRAE_HOME` reaches only the child, never the worker's own
 * process env. `HOME` itself is read from the composed env for the same reason.
 */
export function resolveTraexChildHome(input: {
  baseEnv: NodeJS.ProcessEnv;
  envPolicy?: EnvPolicy;
  envUnset?: readonly string[];
  perBotEnv?: Record<string, string>;
  mojoEnv?: Record<string, string> | undefined;
}): string {
  const composed: NodeJS.ProcessEnv = {
    ...buildSessionChildEnv(input.baseEnv, input.envPolicy, input.envUnset),
    ...(input.perBotEnv ?? {}),
    ...(input.mojoEnv ?? {}),
  };
  const configured = composed.TRAE_HOME?.trim();
  if (configured) return expandHome(configured);
  const home = composed.HOME?.trim();
  return join(home && home.length > 0 ? expandHome(home) : homedir(), '.trae');
}

/** TraeX and CoCo share the same Codex-compatible TOML configuration. */
export function traeConfigPath(env: NodeJS.ProcessEnv = process.env): string {
  return join(traeHomeFor(env), 'traecli.toml');
}

/** Shared plugin cache read by the traecli binary at startup. Sandbox callers
 *  must expose this through sandboxPinnedReadonlyPath, never authPaths, writable
 *  files, or the ordinary realpath-only readonlyRoots channel: plugin code is
 *  shared with other bots and non-sandboxed TRAE panes. */
export function traePluginsPath(env: NodeJS.ProcessEnv = process.env): string {
  return join(traeHomeFor(env), 'plugins');
}

/** Resolve the plugin-cache declaration for the file sandbox without allowing
 *  a symlink to widen the grant through the worker's realpath canonicalization.
 *  A missing directory remains a declaration: keepExisting later drops it. Any
 *  existing non-directory (including a dangling link) fails before policy
 *  generation, rather than exposing its target or leaving the CLI's lexical
 *  plugin path unmounted by bwrap. */
export function traeSandboxPluginsPath(env: NodeJS.ProcessEnv = process.env): string {
  const path = traePluginsPath(env);
  let stats: ReturnType<typeof lstatSync>;
  try {
    stats = lstatSync(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return path;
    throw new Error(`[file-sandbox] cannot verify TRAE plugin cache at ${path}: ${error instanceof Error ? error.message : String(error)}`, { cause: error });
  }
  if (!stats.isDirectory()) {
    throw new Error(`[file-sandbox] refusing TRAE plugin cache at ${path}: expected a real directory; symlinks and other file types are unsupported because realpath could widen the read-only grant to an unintended target`);
  }
  return path;
}

/** Per-install identifier at the TRAE data root. TRAE CLI (0.213.x verified
 *  under strace) opens it O_RDWR|O_CREAT on EVERY start of its embedded app
 *  server — even when it already exists — and aborts the whole TUI with
 *  "failed to start embedded app server: Read-only file system (os error 30)"
 *  when the open fails. The file sandbox therefore binds exactly this file
 *  read-write (see CliAdapter.sandboxWritableFiles), never the whole root. */
export function traeInstallationIdPath(env: NodeJS.ProcessEnv = process.env): string {
  return join(traeHomeFor(env), 'installation_id');
}

/** TRAE's state root (SQLite DBs, history, sessions) the sandbox binds
 *  read-write for a child running with `env`. */
export function traeCliStatePath(env: NodeJS.ProcessEnv = process.env): string {
  return join(traeHomeFor(env), 'cli');
}

/** SQLite database holding the `threads` table (one row per interactive
 *  session). Used to reverse-map a botmux session id to a TRAE-native session
 *  UUID (buildArgs/buildResumeCommand) and as the session/path index for
 *  rollout-based transcript bridging. */
export function traeStateDbPath(): string {
  return join(traeHome(), 'cli', 'state_5.sqlite');
}

/** Global submit log — TRAE appends one JSON line (`{session_id, ts, text}`,
 *  byte-identical to Codex's format) here on every successful user submit
 *  across all sessions, AT SUBMIT TIME. This is the authoritative submit-
 *  confirmation source: unlike the per-session rollout JSONL, a message parked
 *  by TRAE's type-ahead queue while a turn is running is written here
 *  immediately, whereas the rollout only records it once the running turn
 *  dequeues it (which can exceed the worker's submit-confirmation deadline and
 *  fire a false "submission couldn't be confirmed" warning). Shared by every
 *  TRAE pane under one TRAE_HOME, so a match needs a pid-ownership filter to
 *  avoid attributing a sibling pane's identical text — mirrors codexHistoryPath. */
export function traeHistoryPath(): string {
  return join(traeHome(), 'cli', 'history.jsonl');
}

/** Per-session rollout JSONL files live under dates here, e.g.
 *  sessions/2026/06/04/rollout-<timestamp>-<uuid>.jsonl. The threads table
 *  stores the absolute path per session. */
export function traeSessionsRoot(): string {
  return join(traeHome(), 'cli', 'sessions');
}

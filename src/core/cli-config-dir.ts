/**
 * Per-bot CLI config profile (`cliConfigDir`): launch the CLI against a config
 * dir other than its default, e.g. Claude Code with `CLAUDE_CONFIG_DIR=~/.claude-api`.
 *
 * Why a first-class field instead of a wrapper script via `cliPathOverride`:
 * botmux derives its hook install target, transcript / pid-state paths,
 * `.claude.json` folder trust and MCP gateway entry from the CLI's data root.
 * A wrapper that swaps the dir behind botmux's back leaves all of those pointing
 * at `~/.claude`. Declaring the dir lets the adapter (see
 * `claudeConfigProfileVariant`) move every derived path with it.
 *
 * Claude is compatible with the file sandbox: a sandboxed bot still gets its own
 * BOT_HOME data root, provisioned FROM this profile instead of `~/.claude`.
 * Local Codex pty/tmux also supports this field, through CODEX_HOME. Its
 * profile, input receipts and rollouts share that directory; competing
 * home owners and sandbox launchers are rejected by codex-config-home.
 *
 * Pure and dependency-free: shared by the loader, adapter registry, daemon IPC
 * and the Dashboard bundle.
 */

/** CLIs whose launch honors `cliConfigDir`. */
export function cliSupportsConfigDir(cliId: string | undefined): boolean {
  return cliId === 'claude-code' || cliId === 'codex';
}

/** Environment variable that carries the profile into the CLI process. */
export function cliConfigDirEnvKey(cliId: string | undefined): string | undefined {
  return cliId === 'claude-code' ? 'CLAUDE_CONFIG_DIR' : cliId === 'codex' ? 'CODEX_HOME' : undefined;
}

export const CLI_CONFIG_DIR_MAX = 1024;

/**
 * Accepts an absolute path or a `~/`-prefixed one (expanded at launch, so the
 * stored value stays portable and readable). Returns undefined for "unset"
 * (missing / blank) and throws for a value that cannot be a profile dir — a
 * relative path would resolve against whatever cwd the spawning process has.
 */
export function normalizeCliConfigDir(raw: unknown): string | undefined {
  if (raw === undefined || raw === null) return undefined;
  if (typeof raw !== 'string') throw new Error('cliConfigDir must be a string');
  const value = raw.trim().replace(/(.)\/+$/, '$1');
  if (!value) return undefined;
  if (value.length > CLI_CONFIG_DIR_MAX) throw new Error('cliConfigDir is too long');
  if (value.includes('\0')) throw new Error('cliConfigDir contains a NUL byte');
  if (!(value.startsWith('/') || value === '~' || value.startsWith('~/'))) {
    throw new Error('cliConfigDir must be an absolute path or start with ~/');
  }
  return value;
}

/** Facts about a session needed to resolve its effective config directory. */
export interface SessionCliConfigDirInput {
  cliId?: string;
  /** `Session.agentFrozen`: the session has frozen its launch identity. */
  agentFrozen?: boolean;
  /** `Session.cliConfigDir`: explicit dir frozen at first launch/fork. */
  sessionCliConfigDir?: string;
  /** Codex named-profile home frozen at creation. */
  codexProfileHome?: string;
  /** Live `BotConfig.cliConfigDir`; only inherited by never-frozen sessions. */
  botCliConfigDir?: string;
  adoptedFrom?: unknown;
  /**
   * Per-session `/cli` or Entry-Agent launch snapshot. An Entry-Agent snapshot
   * freezes its own `cliConfigDir` (string); an explicit `null` means this
   * choice uses the CLI default and must not inherit the Bot dir; a field
   * omitted by historical snapshots keeps the session-frozen fallback.
   */
  cliLaunchSnapshot?: { cliConfigDir?: string | null } | null;
  /** A pooled instance binding owns its own home. */
  cliInstanceBinding?: unknown;
}

function bindingCodexHome(binding: unknown): string | undefined {
  if (!binding || typeof binding !== 'object') return undefined;
  const codexHome = (binding as { codexHome?: unknown }).codexHome;
  return typeof codexHome === 'string' && codexHome ? codexHome : undefined;
}

/**
 * Explicit instance bindings (`pool`/`default`/`goal`) are account allocations
 * born with the session, so their home is the durable authority. A `legacy`
 * binding is only a best-effort backfill synthesized from the bot's default
 * home by `legacyCodexInstanceBinding`; it does not read the session's real
 * frozen `cliConfigDir`. Letting it win would redirect a migrated custom-home
 * session away from the home that actually owns its history, so legacy
 * bindings keep the historical frozen-dir/profile fallback order.
 */
function explicitBindingCodexHome(input: SessionCliConfigDirInput): string | undefined {
  if (input.cliId !== 'codex') return undefined;
  const binding = input.cliInstanceBinding;
  if (!binding || typeof binding !== 'object') return undefined;
  if ((binding as { source?: unknown }).source === 'legacy') return undefined;
  return bindingCodexHome(binding);
}

/**
 * Resolve the effective config/profile directory for daemon-side auxiliary
 * entries that build commands or discover files outside the worker spawn path
 * (local terminal opener, `/list-slash-command` discovery).
 *
 * Precedence mirrors the worker launch/freeze semantics in worker-pool: an
 * explicit Codex instance binding's frozen home is the account authority, then
 * a per-session launch snapshot's own dir (or its explicit null) is the
 * authority for `/cli`/Entry-Agent choices; the explicitly frozen session dir
 * and frozen Codex profile home follow. A `legacy` migration binding is not
 * used as a home source here at all: it is synthesized from the bot default
 * home rather than frozen with the session, so legacy sessions keep the
 * pre-change fallback order (the binding still only disables the Bot-dir
 * inheritance); a session that already froze its launch identity keeps the
 * root it froze (an unset dir means the CLI default was frozen for a
 * default-home session and must stay the default); only a never-frozen
 * ordinary session inherits the live Bot config dir. Adopted sessions and
 * pooled instance bindings never inherit the Bot dir.
 */
export function resolveSessionCliConfigDir(input: SessionCliConfigDirInput): string | undefined {
  if (!cliSupportsConfigDir(input.cliId)) return undefined;
  if (input.adoptedFrom) return undefined;

  // An explicit pool/goal/default Codex binding is the durable account routing
  // for the session and outranks the frozen directory and the ambient host home.
  const boundCodexHome = explicitBindingCodexHome(input);
  if (boundCodexHome) return boundCodexHome;

  // A per-session launch snapshot is the frozen authority for its CLI choice.
  if (input.cliLaunchSnapshot) {
    const snapshotDir = input.cliLaunchSnapshot.cliConfigDir;
    if (typeof snapshotDir === 'string' && snapshotDir.trim()) return snapshotDir;
    // Explicit null: this /cli/Entry choice deliberately has no config dir.
    if (snapshotDir === null) return undefined;
    // Historical snapshot without the field: fall through to the session's
    // frozen dir/profile, but the Bot fallback below stays disabled.
  }

  // Explicitly frozen session directory. An unset value here means the CLI
  // default was frozen for a default-home session and must not be back-filled
  // from a Bot config changed after the session was created.
  if (input.sessionCliConfigDir) return input.sessionCliConfigDir;
  if (input.cliId === 'codex' && input.codexProfileHome) return input.codexProfileHome;

  if (input.agentFrozen || input.cliInstanceBinding || input.cliLaunchSnapshot) return undefined;
  return input.botCliConfigDir;
}

/**
 * Passthrough / daemon command sets — extracted into a leaf module so both the
 * command router ({@link ../core/command-handler.js}) and the `/botconfig` config
 * store ({@link ../services/bot-config-store.js}) can share the normalization
 * without a circular import (command-handler already imports the config store).
 */

/**
 * Slash commands handled by the daemon itself (open a conversation / act on the
 * chat) rather than relayed to the CLI. Used both for routing and to reject
 * `customPassthroughCommands` entries that would shadow a daemon command.
 */
import { DAEMON_COMMANDS } from './command-schema.js';
export { DAEMON_COMMANDS };

/**
 * Slash commands that are forwarded verbatim to the underlying CLI (e.g.
 * Claude Code's `/compact`, `/model`, `/usage`). The daemon does NOT handle
 * these — it just relays them to the worker via a raw_input IPC message,
 * bypassing the normal prompt-wrapping and bracketed-paste path so the CLI's
 * own slash-command parser sees them.
 */
export const PASSTHROUGH_COMMANDS = new Set([
  '/compact', '/model', '/clear', '/plugin', '/usage',
  '/new',
  // 只读 / 低副作用，飞书卡片里能直接吐文本：
  '/context', '/cost', '/mcp', '/diff',
  '/code-review', '/security-review', '/review',
  // Codex：/btw 向当前会话追加一条旁注/引导消息
  '/btw',
  // 推理强度调档。放全局（而非某个 adapter 的 defaultPassthroughCommands）是刻意的：
  //   ① 这里的命令本就是「尽力透传」——/plugin /mcp /btw 也并非所有 CLI 都支持，
  //      CLI 认得就生效、认不得顶多回一句 unknown-command（不崩溃 / 不损坏 / 不泄露）。
  //      Claude Code(2.1.220+) / Seed / Relay 原生支持 /effort。Codex 的 effort
  //      通过 model_reasoning_effort / 原生模型菜单设置，不依赖此命令；误透传只会
  //      得到 unknown-command，不会改写 Codex 配置。
  //   ② 全局集合刻意不带「空 topic 冷启动」能力（那只认 adapter 层的
  //      defaultPassthroughCommands，见 isInitialSessionPassthrough）——/effort 是
  //      「调档」而非「开一段工作」的命令，空话题里单发 /effort 不应凭空拉起会话。
  //      对照 /goal（开启目标工作）仍留在 adapter 层，保留其冷启动语义。
  '/effort',
  // Codex 原生 /fast 切换 service_tier。放全局 passthrough（同 /effort，非 adapter
  // 冷启动层）：botmux 不接管,只把命令透传给 Codex 让它自己切档,卡片只读展示当前
  // 档位徽标。刻意不进 adapter defaultPassthroughCommands —— owner 政策是空话题里
  // 单发 /fast 不该凭空拉起会话（它是「调档」非「开一段工作」）。别的 CLI 认不得
  // 顶多回 unknown-command,不崩溃 / 不泄露。
  //
  // ⚠️ 能力边界（只对原生 paste TUI 成立）：passthrough 是往 CLI 敲字（PTY write）。
  // Codex RPC 模式的 pane 是纯 viewer、无 terminal input（turn 走 JSON-RPC）,
  // /fast 敲进去到不了 app-server;codex+Riff 后端把文本+回车当两次远端 task。这两
  // 种形态下 /fast 不会真正切档,徽标也只反映 rollout 实际记录（RPC app-server 仍写
  // rollout;Riff 无 rollout/tier 概念,tracker 只在 structuredBridgeIsCodex 且有
  // rollout 时 bind,天然 fail-closed 不显示徽标）。此处仅登记 passthrough 语义,不
  // 声称在非 paste 形态下能切档。
  '/fast',
]);

/**
 * CLI slash commands answered locally with no model request: delivered as a
 * passthrough (`raw_input`) turn, they neither arm a warm idle-auto-compact
 * stretch nor produce an assistant transcript reply (so interactive workers
 * settle their turn on the post-write idle prompt edge instead of stranding
 * unified reply cards in "working"). Anything else typed as a passthrough
 * (`/compact`, `/review`, `/code-review`, `/security-review`, `/btw`, `/goal`,
 * custom skills/commands, …) reaches the model and must NEVER appear here.
 */
export const LOCAL_CLI_COMMANDS: ReadonlySet<string> = new Set([
  '/model', '/cost', '/context', '/usage', '/status', '/mcp', '/effort', '/fast',
  '/plugin', '/plugins', '/diff', '/clear', '/new', '/config', '/help', '/memory',
  '/permissions', '/approvals', '/doctor', '/agents', '/hooks', '/resume',
  '/export', '/theme', '/vim', '/statusline', '/output-style',
  // Claude Code: `/advisor <model|off>` only switches the advisor model locally
  // ("Advisor set to …", composer back to empty; checked on 2.1.334).
  '/advisor',
]);

export function isLocalCliCommand(cmd: string): boolean {
  const trimmed = cmd.trim();
  if (!trimmed || /[\r\n]/.test(trimmed)) return false;
  return LOCAL_CLI_COMMANDS.has(trimmed.split(/\s+/)[0]!.toLowerCase());
}

/**
 * Shape of a slash-command token: leading `/`, an alphanumeric first char, then
 * `[a-z0-9:_-]`. Shared by passthrough normalization AND the grant-restriction
 * gate ({@link ../daemon.js}'s `grantRestrictedSlashCommandText`) so a custom
 * passthrough command can't slip past the restriction check via a shape one
 * recognizes but the other doesn't (e.g. `/foo:bar`, `/1cmd` — colon / leading
 * digit). Keep the two in lockstep: anything passthrough accepts must also be
 * recognized as a command by the restriction gate.
 */
export const SLASH_COMMAND_SHAPE = /^\/[a-z0-9][a-z0-9:_-]*$/;

/** Runner adapters speak a framed stdin protocol, not an interactive TUI; ebsd
 * requires every user message to pass through its service-user envelope and
 * structured turn ledger. Raw passthrough (a literal `/compact\n` written to the
 * PTY) bypasses that framing entirely: dsh's runner logs `ignoring non-frame
 * input` and drops it, while mira/mir enqueue the line as an ordinary USER
 * MESSAGE and burn a turn asking the model about it.
 *
 * Riff has no local CLI: RiffBackend turns every write into a remote task
 * prompt behind its system-prompt block, so the command text and the submit
 * Enter become two separate remote tasks and no slash parser ever sees the
 * command. A Riff session always carries cliId `riff` (spawn-time CLI/backend
 * pairing, see remote-cli-ids), so the id stands for the backend here.
 *
 * Residual boundary: this predicate keys on cliId, so a historical session row
 * persisted before the pairing invariant (cliId other than `riff` while
 * backendType is `riff`) would not match. Such a pairing cannot be constructed
 * by current code, and the next spawn reconciles it via
 * resolvePairedSpawnBackendType (persistent-backend → reconcilePairedBackendId):
 * that cliId is not remote while the resolved backend is, so the second branch
 * discards the remote backend and falls back to the daemon default (or `pty`
 * when the default is itself remote). Until then only that stale row keeps the
 * old, already-broken raw-passthrough behaviour.
 *
 * ⚠️ This set lives in this dependency-free leaf — not in command-handler — so
 * the Lark card builder can gate its own `/compact` affordance on the SAME
 * predicate the router uses. Importing command-handler from card-builder would
 * cycle (command-handler imports card-builder). The `remote-cli-ids.ts` header
 * documents what happens when a card open-codes a single id instead: adding mojo
 * left 11 PTY quick-action buttons that silently did nothing. Any gate deciding
 * "can this CLI receive typed input" must call the predicate below, never
 * hand-write a member of this set. */
const NO_RAW_PASSTHROUGH_CLI_IDS: ReadonlySet<string> = new Set(['codex-app', 'mira', 'mir', 'dsh', 'dsh-web', 'ebsd', 'minimax', 'atomcode', 'qodercli', 'riff', 'onlyloops', 'linbo', 'arkloop']);

/**
 * True for a CLI with no raw-passthrough surface (see
 * {@link NO_RAW_PASSTHROUGH_CLI_IDS}).
 *
 * `dsh` is RUNTIME-DEPENDENT: a bot with `dshRuntime: 'tui'` runs the PTY-driven
 * `dsh-tui` adapter — a genuine interactive TUI (same interaction model as
 * claude-code) that DOES accept a raw `/compact`. That resolution happens inside
 * the worker (`worker.ts`'s `cfg.cliId === 'dsh' && cfg.dshRuntime === 'tui'`),
 * so daemon/card-side callers only ever see the bare `'dsh'` and must pass the
 * runtime to get the right answer.
 *
 * `dshRuntime` is read from the LIVE bot config, never from
 * `SessionCliLaunchSnapshotV1` — that snapshot has no such field, and the worker
 * likewise pairs a frozen `cliId` with the live `dshRuntime`. Reading bot config
 * therefore matches what actually spawns.
 *
 * Omitting `opts` is deliberately FAIL-CLOSED: bare `'dsh'` resolves to the
 * headless JSON-RPC runner and returns true (no raw surface). Refusing a
 * passthrough is recoverable; feeding one to a runner wedges the session or
 * burns a turn.
 */
export function cliHasNoRawPassthroughSurface(
  cliId: string | undefined,
  opts?: { dshRuntime?: 'official' | 'tui' },
): boolean {
  if (!cliId) return false;
  if (cliId === 'dsh' && opts?.dshRuntime === 'tui') return false;
  return NO_RAW_PASSTHROUGH_CLI_IDS.has(cliId);
}

/** Card compaction can also use MiniMax/AtomCode/Qoder CLI's framed ACP input. This narrow
 * capability does not enable arbitrary raw TUI commands for their runners. */
export function cliSupportsCompactAction(
  cliId: string | undefined,
  opts?: { dshRuntime?: 'official' | 'tui' },
): boolean {
  return cliId === 'codex-app' || cliId === 'minimax' || cliId === 'atomcode' || cliId === 'qodercli' || cliId === 'onlyloops' || !cliHasNoRawPassthroughSurface(cliId, opts);
}

/** Framed runner CLIs with no general raw-passthrough TUI surface that still
 * accept a narrow fixed set of slash commands via their framed stdin protocol
 * (bypassing BotMux's `<sender><user_message>` XML envelope). Kept alongside
 * {@link NO_RAW_PASSTHROUGH_CLI_IDS} so `resolvePassthroughCommands` and
 * `/list-slash-command` stay in lockstep while preserving
 * `cliHasNoRawPassthroughSurface(cliId) === true` for TUI-only surfaces. */
const NARROW_FRAMED_PASSTHROUGH_COMMANDS: Readonly<Record<string, readonly string[]>> = {
  'codex-app': ['/compact'],
  atomcode: ['/compact'],
  qodercli: ['/compact'],
  onlyloops: ['/compact'],
};

export function narrowFramedPassthroughCommands(cliId: string | undefined): readonly string[] {
  if (!cliId) return [];
  return NARROW_FRAMED_PASSTHROUGH_COMMANDS[cliId] ?? [];
}

/**
 * True when raw CLI input is a `/compact` command-family invocation: the first
 * whitespace-delimited token is `/compact` (case-insensitive), so the argument
 * form `/compact focus on auth` is recognized as the same command as the bare
 * `/compact` maintenance line. The worker's compact-specific safety gates
 * (busy queue hold, prompt-ready suppression, untouched-write recovery) keyed
 * on an exact bare-string comparison and otherwise let the argument form —
 * which the atomcode/qoder narrow chat route permits — bypass those gates.
 * Matching by first token also avoids prefix false positives such as
 * `/compactness`.
 */
export function isCompactCommandContent(content: string | undefined | null): boolean {
  if (!content) return false;
  const firstToken = content.trim().split(/\s+/, 1)[0] ?? '';
  return firstToken.toLowerCase() === '/compact';
}

/** Session model picker and reply-card model switching can also use OnlyLoops's
 *  framed ACP control channel (`session/set_model`), without enabling arbitrary
 *  raw TUI passthrough commands. */
export function cliSupportsSessionModelAction(
  cliId: string | undefined,
  opts?: { dshRuntime?: 'official' | 'tui' },
): boolean {
  return cliId === 'onlyloops' || !cliHasNoRawPassthroughSurface(cliId, opts);
}

/**
 * Whether a session model pick is applied through the managed restart's launch
 * path instead of a raw `/model <slug>` write into the CLI generation that is
 * about to be torn down. Sending both races the writer's text/Enter window
 * against restart teardown and can surface a false `raw_input_write_failed`
 * even though the replacement process already starts with the pinned model.
 *
 * - codex / onlyloops: dedicated branches (one-shot native-thread pin apply for
 *   Codex RPC app-server sessions; framed ACP live switch for OnlyLoops).
 * - traex: the ordinary tmux/hc respawn argv carries `--model <pin>`. Hybrid
 *   RPC (`codexRpcInput`) sessions are the exception: their `--remote resume`
 *   argv deliberately omits `--model` and has no settings/update pin channel
 *   yet, so they still need the native `/model` write today.
 *
 * Other CLIs keep the legacy passthrough + restart path: this predicate only
 * claims restart application where the launch path was verified to carry the
 * pin; an unverified resume semantics must not silently lose the native switch.
 */
export function modelPickUsesManagedRestart(
  cliId: string | undefined,
  opts: { rpcHybrid?: boolean } = {},
): boolean {
  if (cliId === 'codex' || cliId === 'onlyloops') return true;
  if (cliId === 'traex' && opts.rpcHybrid !== true) return true;
  return false;
}

/**
 * Normalize a single custom passthrough command: lowercase, must match the
 * slash-command shape, and must not shadow a daemon command (passthrough is
 * checked BEFORE DAEMON_COMMANDS in the router). Returns null for anything that
 * doesn't qualify. Does NOT prepend the leading `/` — callers that accept bare
 * user input should add it first (see {@link parseCustomPassthroughInput}).
 *
 * Internal whitespace joins with `-`: CLI slash commands are single tokens
 * (`/ultra-goal`) while users naturally type the name with a space
 * (`/Ultra Goal`). Collapsing before the shape test keeps the grant gate and
 * router seeing only one well-formed token.
 */
export function normalizePassthroughCommand(cmd: unknown): string | null {
  if (typeof cmd !== 'string') return null;
  const normalized = cmd.trim().toLowerCase().replace(/\s+/g, '-');
  if (!SLASH_COMMAND_SHAPE.test(normalized)) return null;
  if (DAEMON_COMMANDS.has(normalized)) return null;
  return normalized;
}

/**
 * Parse free-text dashboard / `/botconfig` input into a normalized, deduped
 * custom passthrough command list. Separators are comma/newline, plus a space
 * whose next token starts with `/` (`/goal /export`). A space before a bare
 * word is NOT a separator — the word belongs to the command name and joins
 * with `-` ({@link normalizePassthroughCommand}), so `/Ultra Goal` parses as
 * one command `/ultra-goal` instead of `/ultra` + `/goal`. The leading `/` is
 * optional per entry; illegal and daemon-shadowing entries are dropped.
 * Mirrors the normalization {@link ../bot-registry.js}'s
 * parseBotConfigsFromText applies when loading bots.json, so a round-trip
 * through the card is stable.
 *
 * A greedy entry can glue neighboring words onto punctuation that is not a
 * separator (`/goal ; /export` → token `/goal ;`). When the whole entry fails
 * normalization, it is retried word-by-word on whitespace — but only when its
 * first word is itself a valid command. That guard keeps malformed leaders
 * (`/ Ultra Goal`, whose joined shape starts with `-`) dropped as a whole,
 * while legal commands glued onto trailing punctuation (`/goal (note)`) are
 * rescued. A spaced name that normalizes fine (`/Ultra Goal`) never reaches
 * the fallback, so mixed input like `/Ultra Goal /bad (note)` keeps both
 * entries.
 */
export function parseCustomPassthroughInput(raw: string): string[] {
  const out: string[] = [];
  const normalize = (token: string) =>
    normalizePassthroughCommand(token.startsWith('/') ? token : `/${token}`);
  const add = (token: string) => {
    const norm = normalize(token);
    if (norm) {
      out.push(norm);
      return;
    }
    const parts = token.split(/\s+/).filter(Boolean);
    const first = parts.length ? normalize(parts[0]) : null;
    if (!first) return;
    out.push(first);
    for (const part of parts.slice(1)) {
      const fallback = normalize(part);
      if (fallback) out.push(fallback);
    }
  };
  for (const segment of String(raw ?? '').split(/[,\r\n]+/)) {
    // 一个 entry = 首个 token（带不带 `/` 都行）+ 后续「空白后不是 `/`」的词；
    // 空白后的下一个 `/` 另起一条（`/goal /export`）。
    for (const tok of segment.match(/\/?\S+(?:[^\S\r\n]+(?!\/)\S+)*/g) ?? []) {
      const trimmed = tok.trim();
      if (trimmed) add(trimmed);
    }
  }
  return [...new Set(out)];
}

/**
 * True when a slash-command invocation carries non-whitespace arguments after
 * its leading `/command` token (e.g. `/model gemini-3.1-pro` → true, `/model`
 * or `/model   ` → false). Used for adapter-declared commands whose bare form
 * opens an interactive modal while their parameterized form executes inline.
 */
export function slashInvocationHasArgs(content: string): boolean {
  const trimmed = content.trim();
  if (!trimmed.startsWith('/')) return false;
  return /^\/\S+\s+\S/.test(trimmed);
}

/**
 * Parse free-text input for `canTalkDaemonCommands` — the inverse filter of
 * {@link parseCustomPassthroughInput}: after the same normalization (lowercase,
 * auto `/`), keep ONLY entries that ARE daemon commands. The default stringList
 * parser (parseCustomPassthroughInput) rejects every daemon command, so wiring
 * it to this field would silently drop all valid input.
 */
export function parseCanTalkDaemonCommandsInput(raw: string): string[] {
  const out: string[] = [];
  for (const tok of String(raw ?? '').split(/[\s,]+/)) {
    const trimmed = tok.trim().toLowerCase();
    if (!trimmed) continue;
    const withSlash = trimmed.startsWith('/') ? trimmed : `/${trimmed}`;
    if (DAEMON_COMMANDS.has(withSlash)) out.push(withSlash);
  }
  return [...new Set(out)];
}

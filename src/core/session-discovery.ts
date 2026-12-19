/**
 * Session Discovery — scans tmux panes for running CLI processes that can be adopted.
 *
 * Discovers non-botmux tmux sessions running known CLI binaries (Claude Code,
 * Codex, Aiden, CoCo, Cursor, OpenCode, MTR, Hermes, TRAE, Pi) and collects metadata needed to adopt them.
 */
import { execFileSync, execSync } from 'node:child_process';
import { readdirSync, readFileSync, readlinkSync, realpathSync } from 'node:fs';
import { homedir, platform } from 'node:os';
import { basename, isAbsolute, join } from 'node:path';
import type { CliId } from '../adapters/cli/types.js';
import { CLI_DISPLAY_NAMES } from '../adapters/cli/display-names.js';
import { executableBasename, type CliRuntimeSnapshot } from '../adapters/cli/runtime.js';
import { readClaudeSessionMeta } from '../services/claude-transcript.js';
import { findCodexRolloutByPid } from '../services/codex-transcript.js';
import { isZombieProcess } from './session-scope.js';
import { findCocoSessionByPid } from '../services/coco-transcript.js';
import { findTraexRolloutByPid, readTraexThreadTitle } from '../services/traex-transcript.js';
import { tmuxEnv } from '../setup/ensure-tmux.js';
import { herdrExecutable } from '../utils/herdr-executable.js';
import { defaultWrapperFsIo } from './sandbox-wrapper-launch.js';
import { herdrPaneGrid } from '../utils/herdr-pane-grid.js';
import { cleanLiveAdoptTitle } from '../utils/live-title.js';
import { LSOF_EXEC_OPTIONS } from '../utils/process-open-files.js';
import { PROCESS_TABLE_MAX_BUFFER } from '../utils/exec-limits.js';
import { PROC_STAT_STARTTIME_INDEX, procStatFieldsAfterComm } from '../utils/proc-stat.js';
import { isElectronHelperProcessArgv } from '../utils/electron-process.js';
import { validateOrcaAdoptTarget, type OrcaAdoptableSession } from './orca-adopt-discovery.js';

// macOS 没有 /proc，所以走 ps/lsof/pgrep 兜底。Linux 仍优先走 /proc 快路径。
const IS_LINUX = platform() === 'linux';

// ─── Types ───────────────────────────────────────────────────────────────────

export interface AdoptableSession {
  source: 'tmux' | 'herdr';
  tmuxTarget?: string;       // e.g. "0:2.0"
  panePid?: number;          // tmux pane's shell PID
  cliPid?: number;           // CLI process PID, when the source exposes one
  herdrSessionName?: string;
  herdrTarget?: string;
  herdrPaneId?: string;
  herdrAgentName?: string;
  herdrTerminalId?: string;
  cliId: CliId;              // recognized CLI type
  sessionId?: string;        // CLI session ID
  cwd: string;               // CLI working directory
  startedAt?: number;        // epoch ms
  paneCols: number;          // current pane width
  paneRows: number;          // current pane height
  /** Display name. Herdr: pane label (any CLI) > Claude terminal title
   *  (generic / path-like titles dropped), cleaned to one line of at most 80
   *  code points. TraeX (tmux / herdr without a label): the native thread
   *  title from its state DB, same cleaning, unless the thread is botmux-origin
   *  (see traexLiveTitle). Absent → callers show the cwd basename. */
  title?: string;
  /** Herdr workspace / tab holding the pane, copied from the `agent list` /
   *  `pane list` records discovery already reads (no extra herdr call). */
  herdrWorkspaceId?: string;
  herdrTabId?: string;
  /** Herdr: the manual pane label alone, cleaned like `title`. */
  herdrPaneLabel?: string;
  /** Herdr: the CLI's own title alone — the filtered Claude terminal title (it
   *  already carries a `/rename` name or Claude's auto title) or the TraeX
   *  thread title — cleaned like `title`. `title` = herdrPaneLabel ?? this. */
  herdrNativeTitle?: string;
  /** Herdr names resolved by the /adopt picker's live enrichment
   *  (services/adopt-live-enrich), never by discovery. The tab pair is set
   *  together, only when the tab was found. */
  herdrWorkspaceLabel?: string;
  herdrTabLabel?: string;
  /** The tab label is herdr's position number, not a name the user gave it. */
  herdrTabAutoNamed?: boolean;
  /** Claude: the first real user prompt of the transcript, cleaned like `title`. */
  herdrFirstPrompt?: string;
}

// ─── CLI process name → CliId mapping ────────────────────────────────────────

/** Agent Local's separately distributed executable. Linux TASK_COMM_LEN also
 *  exposes its 18-byte basename as the 15-byte `cursor-agent-lo`; argv retains
 *  the full name. Keep both spellings narrow and explicit until upstream's
 *  verified process shape adds another alias. */
const CURSOR_AGENT_LOCAL_EXECUTABLES = new Set(['cursor-agent-local', 'cursor-agent-lo']);

const CLI_COMM_MAP: Record<string, CliId> = {
  claude: 'claude-code',
  // Claude Code's npm package runs its native `bin/claude.exe`; that is the comm.
  'claude.exe': 'claude-code',
  // Seed / Relay are Claude Code forks (Relay is Seed's new release
  // name). Both rebrand process.title to their product name, so a running
  // session's `/proc/<pid>/comm` is literally `seed` / `relay` (verified on a
  // live host) — map them so `/adopt` can discover live panes by comm, the same
  // way `claude` resolves to claude-code. filterCliId keeps a seed/relay bot
  // from adopting the other's (or claude's) sessions.
  seed: 'seed',
  relay: 'relay',
  codex: 'codex',
  aiden: 'aiden',
  coco: 'coco',
  'cursor-agent': 'cursor',
  'cursor-agent-local': 'cursor',
  'cursor-agent-lo': 'cursor',
  // CoCo 的别名 traecli：某些发行版（如 trae）安装的可执行实际叫
  // `traecli`，tmux pane_current_command 仍显示 "coco" 是因为进程标题被
  // 改写过；macOS 下 `ps -o comm=` 拿到的是真实 argv[0]，因此这里需要
  // 把别名 traecli 也识别成 coco，否则 /adopt 扫不到这种会话。
  traecli: 'coco',
  // 新 TRAE 也可能把进程标题改成 traecli。readComm 会用已加载的可执行文件
  // 消解这个别名；没有可验证身份时仍保留上面的旧 CoCo 映射。
  traex: 'traex',
  opencode: 'opencode',
  opencode2: 'opencode2',
  mimo: 'mimocode',
  mtr: 'mtr',
  hermes: 'hermes',
  pi: 'pi',
  omp: 'oh-my-pi',
  // Grok Build 的可执行就叫 `grok`（原生二进制，comm = basename），映射后
  // live `/adopt` 才能按 comm 发现正在运行的 Grok pane 并进 worker 的
  // grok adopt 分支（transcript bridge / by-pid 绑定都依赖这个入口）。
  grok: 'grok',
  'kiro-cli': 'kiro-cli',
  // The npm launcher appears as node/reasonix.js before its native child starts.
  reasonix: 'reasonix',
  'reasonix.js': 'reasonix',
  agy: 'antigravity',
  // 部分环境的 `~/.local/bin/agy` 是启动 wrapper 脚本，最终 exec 真实二进制
  // `agy-real`；补齐映射以便沙箱叶进程证明（attestSandboxedCliLeaf）与 `/adopt` 发现。
  'agy-real': 'antigravity',
  antigravity: 'antigravity',
};

/** Interpreters and native launchers that may hide the CLI identity in argv.
 *  Cursor Agent is one example on Linux: /proc/<pid>/comm can be `MainThread`
 *  while argv[0] is `/.../cursor-agent` or `/.../agent`. */
const COMM_ARGV_LAUNCHERS = new Set([
  'node', 'node.exe', 'nodejs', 'bun', 'deno', 'python', 'python2', 'python3', 'ruby', 'npx', 'tsx',
  'MainThread',
]);

/** Interactive-shell comms. When a pane's leaf process is one of these AFTER
 *  botmux is ready to type the first prompt, the CLI never actually launched —
 *  e.g. the shell wrapper's `exec <cli>` was pre-empted by a user rcfile that
 *  `exec`-trampolines into another shell. None of the supported CLIs runs AS a
 *  bare shell (they're rust/go binaries or node), so this set never collides
 *  with a healthy CLI leaf. Used by the worker's launch-failure detector. */
const BARE_SHELL_COMMS = new Set([
  'sh', 'bash', 'zsh', 'dash', 'ash', 'ksh', 'mksh', 'fish', 'tcsh', 'csh',
]);

/** True when `comm` names an interactive shell rather than an agent CLI. */
export function isBareShellComm(comm: string | undefined): boolean {
  if (!comm) return false;
  return BARE_SHELL_COMMS.has(comm.startsWith('.') ? comm.slice(1) : comm);
}

/**
 * Let a managed launch wrapper finish its final `exec <cli>` before deciding
 * that the pane is stuck at an interactive shell.
 *
 * A tmux pane can legitimately report the wrapper shell for a few milliseconds
 * after spawn. Treating that single sample as terminal permanently blocks the
 * session even though the CLI starts immediately afterward. Non-shell samples
 * return without delay; only a shell-shaped sample consumes the bounded grace
 * period.
 */
export async function settleLaunchComm(
  read: () => string | undefined,
  opts: { timeoutMs?: number; pollMs?: number } = {},
): Promise<string | undefined> {
  let comm = read();
  if (!isBareShellComm(comm)) return comm;

  const timeoutMs = Math.max(0, opts.timeoutMs ?? 2_000);
  const pollMs = Math.max(1, opts.pollMs ?? 100);
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    await new Promise<void>((resolve) => setTimeout(resolve, pollMs));
    comm = read();
    if (!isBareShellComm(comm)) return comm;
  }
  return comm;
}

/** Classify a confirmed bare-shell launch for diagnostics: 'trampoline' when the
 *  observed leaf shell differs from the shell botmux launched with — the
 *  signature of an rcfile that `exec`-trampolines into another shell (e.g.
 *  `$SHELL`=bash but the pane leaf is zsh). Otherwise 'stuck' (slow/erroring rc,
 *  or the CLI binary not on PATH). `expectedShell` may be '' when the launch
 *  shell is unknown, which yields 'stuck' (no confident trampoline claim). */
export function bareShellLaunchKind(leafComm: string, expectedShell: string): 'trampoline' | 'stuck' {
  return expectedShell && leafComm !== expectedShell ? 'trampoline' : 'stuck';
}

export interface BareShellLaunchGuidance {
  rcFileHint: string;
  manualTerminalGuard: string;
}

export function bareShellLaunchGuidance(leafComm: string, expectedShell: string): BareShellLaunchGuidance {
  if (expectedShell === 'fish') {
    return {
      rcFileHint: '~/.config/fish/config.fish',
      manualTerminalGuard: `status is-interactive; and isatty stdout; and not set -q BOTMUX_MANAGED_SHELL; and exec ${leafComm}`,
    };
  }
  return {
    rcFileHint: expectedShell ? `~/.${expectedShell}rc` : 'shell rc file',
    manualTerminalGuard: `[ -z "$BASH_EXECUTION_STRING" ] && [ -t 1 ] && exec ${leafComm}`,
  };
}

/** Node launch scripts can own a native Codex leaf with a different name.
 * Adopt discovery and renamed native binaries keep their exact filters. */
export function managedCodexLeafExecutable(
  runtime?: Pick<CliRuntimeSnapshot, 'source' | 'executable'>,
  readHead = defaultWrapperFsIo(() => undefined).readHead,
): string | undefined {
  if (runtime?.source !== 'configured') return undefined;
  return isCodexNodeLauncher(readHead(runtime.executable)) ? undefined : runtime.executable;
}

function isCodexNodeLauncher(head: string | undefined): boolean {
  const argv = head?.startsWith('#!') ? head.slice(2).split('\n', 1)[0]!.trim().split(/\s+/) : [];
  const interpreter = basename(argv[0] ?? '');
  const command = basename((interpreter === 'env' ? argv[argv[1] === '-S' ? 2 : 1] : interpreter) ?? '');
  return command === 'node' || command === 'nodejs';
}

export function captureConfiguredCodexExecutable(
  runtime: Pick<CliRuntimeSnapshot, 'source' | 'executable'> | undefined,
  resolvedExecutable: string,
): import('../services/session-contract.js').RuntimeIdentity['configuredExecutable'] {
  if (runtime?.source !== 'configured' && runtime?.source !== 'official') return undefined;
  if (runtime.source === 'official' && !isAbsolute(resolvedExecutable)) return undefined;
  try {
    const resolved = realpathSync(resolvedExecutable);
    const io = defaultWrapperFsIo(() => undefined);
    if (!io.isFile(resolved) || !isCodexNodeLauncher(io.readHead(resolved))) return undefined;
    return { entry: runtime.executable, resolved };
  } catch { return undefined; }
}

/** A configured Codex-compatible runtime opts discovery into an exact binary
 * identity. Without one, callers stay on the legacy static comm map. */
function customCodexExecutableName(filterCliId?: CliId, filterExecutable?: string): string | undefined {
  if (filterCliId !== 'codex' || !filterExecutable?.trim()) return undefined;
  // Preserve an empty basename (for example an invalid directory-only path) as
  // an active-but-unmatchable custom identity. Falling back to the static map
  // here could surface official Codex for a misconfigured custom runtime.
  const name = executableBasename(filterExecutable);
  // Structured config rejects this collision before discovery. Keep the matcher
  // defensive for direct/internal callers: returning an active but impossible
  // name fails closed instead of falling back to the static official map.
  return /^(?:codex|codex\.exe)$/i.test(name) ? '' : name;
}

/** Executable-bearing argv positions for an interpreter/native launcher.
 *
 * argv[0] is always executable identity. For generic launchers, the first
 * non-option token after launcher flags is the script/program slot; every later
 * token belongs to that program and must never establish CLI identity. This
 * intentionally accepts common shapes such as
 * `node --enable-source-maps /path/vendor-codex`, while refusing
 * `node /srv/unrelated.js vendor-codex`.
 *
 * Options that take a separate value may make the script slot ambiguous. In
 * that case this conservative parser can produce a false negative, which is the
 * required fail-closed direction for adopt discovery. */
function launcherExecutableSlots(argv: string[], node = false): string[] {
  if (argv.length === 0) return [];
  const slots = [argv[0]!];
  for (let index = 1; index < argv.length; index++) {
    const arg = argv[index]!;
    if (arg === '--') {
      if (index + 1 < argv.length) slots.push(argv[index + 1]!);
      break;
    }
    if (arg.startsWith('-')) {
      // Only skip flags whose arity is unambiguous here. An unknown flag may
      // consume the next token (`node --require value script`); treating that
      // value as the script would recreate the arbitrary-argv false positive.
      // `--foo=value` carries its own value. Keep this allow-list deliberately
      // tiny and grow it only with a verified launcher shape.
      if (arg.includes('=') || arg === '--enable-source-maps' || (node && arg === '--no-warnings')) continue;
      break;
    }
    slots.push(arg);
    break;
  }
  return slots;
}

export function isGenericLauncherComm(comm: string | undefined): boolean {
  const normalizedComm = comm?.startsWith('.') ? comm.slice(1) : comm;
  return normalizedComm ? COMM_ARGV_LAUNCHERS.has(normalizedComm) : false;
}

/** Canonical launcher name for worker wrapper-identity parsing. Unlike adopt
 * discovery, a configured wrapper may use a versioned interpreter filename;
 * normalize that name so only its script can establish wrapper identity. */
export function wrapperGenericLauncherComm(comm: string | undefined): string | undefined {
  const normalizedComm = comm?.startsWith('.') ? comm.slice(1) : comm;
  if (!normalizedComm) return undefined;
  if (COMM_ARGV_LAUNCHERS.has(normalizedComm)) return normalizedComm;
  const match = /^(node|nodejs|bun|deno|python|ruby)(?:[-_.]?v?\d+(?:\.\d+)*)(?:\.exe)?$/.exec(normalizedComm);
  if (!match) return undefined;
  const launcher = match[1]!;
  return launcher === 'nodejs' ? 'node' : launcher;
}

/** Return only argv positions that can establish executable identity for this
 * process. Generic launchers may carry the script/program after a small,
 * explicitly understood flag prefix; ordinary processes are limited to
 * argv[0]. Never scan arbitrary program arguments. Shared with Codex RPC pane
 * ownership so adopt discovery and stale-remote detection fail closed in the
 * same direction. */
export function processExecutableArgvSlots(
  comm: string | undefined,
  argv: string[],
): string[] {
  return isGenericLauncherComm(comm)
    ? launcherExecutableSlots(argv, comm === 'node' || comm === 'nodejs' || comm === 'node.exe')
    : argv.slice(0, 1);
}

/** Cursor's descendant BFS normally trusts comm only, because a wrapper's
 *  arbitrary arguments can name its payload. Agent Local may instead run as
 *  MainThread, so admit its exact executable names only from argv[0] or the
 *  constrained launcher-script slot — never from later program arguments. */
function isCursorAgentLocalExecutable(arg: string): boolean {
  return CURSOR_AGENT_LOCAL_EXECUTABLES.has(executableBasename(arg));
}

function hasCursorAgentLocalExecutableArgv(comm: string, argv: string[]): boolean {
  return processExecutableArgvSlots(comm, argv).some(isCursorAgentLocalExecutable);
}

/** `agy-real` 仅从原生 comm 或受限可执行 argv 槽位识别，绝不从无关脚本的普通程序参数误判。 */
function isAntigravityRealExecutable(arg: string): boolean {
  const base = executableBasename(arg);
  return (base.startsWith('.') ? base.slice(1) : base) === 'agy-real';
}

function hasAntigravityRealExecutableArgv(comm: string, argv: string[]): boolean {
  // Node 24 names its main thread MainThread even when argv[0] is the
  // interpreter. Resolve the launcher from argv[0] in that case so the
  // interpreter's flag arity (e.g. node's --no-warnings) is honored instead
  // of parsing with the thread-name comm. Native Cursor processes can use the
  // same comm with a non-interpreter argv[0]; those stay out of the
  // script-slot path.
  const slotComm = antigravitySlotComm(comm, argv[0]);
  if (slotComm === undefined) return false;
  return processExecutableArgvSlots(slotComm, argv).some(isAntigravityRealExecutable);
}

/**
 * Comm to feed the constrained argv-slot parser for the agy-real check.
 * Ordinary interpreter comms are returned unchanged. A `MainThread` comm is a
 * thread name rather than an executable, so derive the launcher from argv[0]:
 * a known interpreter (node/nodejs/bun/…, including versioned names) yields
 * its canonical name, while a Cursor-native argv0 or an argv0 that resolves
 * back to `MainThread` (covering `MainThread` and dot-prefixed `.MainThread`)
 * fails closed with undefined.
 */
function antigravitySlotComm(comm: string, argv0: string | undefined): string | undefined {
  const normalizedComm = comm.startsWith('.') ? comm.slice(1) : comm;
  if (normalizedComm !== 'MainThread') return comm;
  if (!argv0) return undefined;
  const executable = executableBasename(argv0);
  if (!executable) return undefined;
  const launcher = wrapperGenericLauncherComm(executable);
  // wrapperGenericLauncherComm accepts MainThread (it is in the launcher set)
  // and strips a leading dot, so MainThread/.MainThread resolves to the thread
  // name rather than an interpreter and must stay excluded.
  if (!launcher || launcher === 'MainThread') return undefined;
  return launcher;
}

export function cliIdForComm(
  comm: string,
  filterCliId?: CliId,
  filterExecutable?: string,
): CliId | undefined {
  const normalizedComm = comm.startsWith('.') ? comm.slice(1) : comm;
  const customCodexName = customCodexExecutableName(filterCliId, filterExecutable);
  if (customCodexName !== undefined) {
    // `node`, `python`, etc. are launchers, not proof that every process using
    // that interpreter is the configured Codex-compatible runtime. Their script
    // identity is checked from constrained argv slots below.
    if (COMM_ARGV_LAUNCHERS.has(normalizedComm)) return undefined;
    return normalizedComm === customCodexName ? 'codex' : undefined;
  }
  const direct = CLI_COMM_MAP[comm] ?? CLI_COMM_MAP[normalizedComm];
  // Cursor's agent binary may be installed as the generic name `agent`. Only
  // accept that alias when a Cursor bot is explicitly asking, otherwise a broad
  // /adopt scan could mistake unrelated agent processes for Cursor sessions.
  if (filterCliId === 'cursor' && normalizedComm === 'agent') return 'cursor';
  // MTR is an OpenCode fork and some installs still expose the underlying
  // native process as "opencode". When an MTR bot asks to adopt, treat that
  // process as MTR so the bot's filter does not hide its own sessions.
  if (filterCliId === 'mtr' && direct === 'opencode') return 'mtr';
  return direct;
}

/** /proc/<pid>/cmdline → argv (Linux fast path; ps fallback for macOS). */
export function readCmdline(pid: number, options: { exact?: boolean } = {}): string[] {
  try {
    return readFileSync(`/proc/${pid}/cmdline`, 'utf-8').split('\0').filter(Boolean);
  } catch {
    // `ps args` loses argv boundaries. It remains useful for executable
    // discovery, but cannot distinguish a command from words inside a prompt
    // or an option value (macOS and procfs-denied Linux).
    if (options.exact) return [];
    try {
      const out = execFileSync('ps', ['-o', 'args=', '-p', String(pid)], {
        encoding: 'utf-8', stdio: ['ignore', 'pipe', 'ignore'],
        maxBuffer: PROCESS_TABLE_MAX_BUFFER,
      });
      return out.trim().split(/\s+/).filter(Boolean);
    } catch { return []; }
  }
}

const CODEX_VALUE_OPTIONS = new Set([
  '-c', '--config', '-m', '--model', '-p', '--profile', '-s', '--sandbox',
  '-a', '--ask-for-approval', '-C', '--cd', '-i', '--image', '--add-dir',
  '--enable', '--disable', '--local-provider', '--remote', '--remote-auth-token-env',
]);
const CODEX_NONINTERACTIVE_COMMANDS = new Set([
  'debug', 'completion', 'exec', 'e', 'review', 'login', 'logout', 'mcp',
  'mcp-server', 'app-server', 'exec-server', 'app', 'sandbox', 'apply', 'a',
  'cloud', 'features', 'help', 'update', 'doctor', 'plugin', 'remote-control',
  'queue', 'archive', 'unarchive', 'delete', 'migrate-rollouts', 'migrate-nfs-db',
]);

/** A wrapper may run a Codex metadata command before starting the actual TUI.
 *  Inspect only the root command, skipping known option values: a model/profile
 *  called "debug", or a prompt after `--`, must not look like a probe. Missing
 *  argv retains the comm-based contract used when process inspection is denied. */
export function isNonInteractiveCodexArgv(argv: string[]): boolean {
  let interactiveSubcommand = false;
  for (let index = 1; index < argv.length; index++) {
    const arg = argv[index]!;
    if (arg === '--') return false;
    if (CODEX_VALUE_OPTIONS.has(arg)) { index++; continue; }
    if (arg === '--help' || arg === '-h' || arg === '--version' || arg === '-V') return true;
    if (arg.startsWith('-')) continue;
    if (interactiveSubcommand) continue;
    if (arg === 'resume' || arg === 'fork') { interactiveSubcommand = true; continue; }
    return CODEX_NONINTERACTIVE_COMMANDS.has(arg);
  }
  return false;
}

const TRAEX_NONINTERACTIVE_COMMANDS = new Set([
  'mcp', 'mcp-server', 'app-server', 'exec', 'e', 'review', 'login', 'logout',
  'completion', 'features', 'help', 'update', 'doctor', 'plugin', 'plugins', 'channel',
  'worktree-apply', 'backend', 'dashboard', 'release-notes', 'connector', 'acp',
  'remote-control', 'sandbox', 'debug', 'models', 'apply', 'a', 'archive', 'queue',
  'delete', 'unarchive', 'exec-server', 'migrate', 'migrate-rollouts',
]);

// TRAE's root options are not identical to Codex's. Keep their actual arity so
// an option value such as `--worktree-base mcp` cannot become a root command.
const TRAEX_VALUE_OPTIONS = new Set([
  '-c', '--config', '--enable', '--disable', '--remote', '--remote-auth-token-env',
  '--disabled-tool', '--worktree-base', '--worktree-mode', '--session-id',
  '--shell-tool-timeout', '-m', '--model', '--local-provider', '-p', '--profile',
  '--permission-mode', '-s', '--sandbox', '-a', '--ask-for-approval', '-C', '--cd',
  '--add-dir', '--allowed-tool', '--disallowed-tool',
]);
const TRAEX_OPTIONAL_VALUE_OPTIONS = new Set(['-w', '--worktree', '--resume']);
const TRAEX_VARIADIC_VALUE_OPTIONS = new Set(['-i', '--image']);
const TRAEX_BOOLEAN_OPTIONS = new Set([
  '--oss', '--strict-config', '--no-daemon', '-y',
  '--dangerously-bypass-approvals-and-sandbox', '--dangerously-bypass-hook-trust',
  '--search', '--no-alt-screen',
]);
const TRAEX_NONINTERACTIVE_FLAGS = new Set(['--acp', '--help', '-h', '--version', '-V', '-v']);

/** Startup probes share the interactive executable's comm. Inspect only the
 * root command after applying TRAE's own option arities. Ambiguous optional or
 * variadic values switch to an interactive tail; an unknown option also keeps
 * the candidate because its following token may be a value, not a command.
 * Missing exact argv is handled by the launcher's post-selection monitor. */
export function isNonInteractiveTraexArgv(argv: string[]): boolean {
  let interactiveSubcommand = false;
  for (let index = 1; index < argv.length; index++) {
    const arg = argv[index]!;
    if (arg === '--') return false;
    if (TRAEX_NONINTERACTIVE_FLAGS.has(arg)) return true;
    if (TRAEX_VALUE_OPTIONS.has(arg)) { index++; continue; }
    if (TRAEX_VARIADIC_VALUE_OPTIONS.has(arg)) {
      interactiveSubcommand = true;
      while (index + 1 < argv.length && argv[index + 1] !== '--' && !argv[index + 1]!.startsWith('-')) index++;
      continue;
    }
    if (TRAEX_OPTIONAL_VALUE_OPTIONS.has(arg)) {
      interactiveSubcommand = true;
      const next = argv[index + 1];
      if (next && next !== '--' && !next.startsWith('-')) index++;
      continue;
    }
    if (arg.startsWith('-')) {
      const equals = arg.indexOf('=');
      if (equals >= 0) {
        const option = arg.slice(0, equals);
        if (TRAEX_OPTIONAL_VALUE_OPTIONS.has(option) || TRAEX_VARIADIC_VALUE_OPTIONS.has(option)) {
          interactiveSubcommand = true;
        }
        continue;
      }
      if (TRAEX_BOOLEAN_OPTIONS.has(arg)) continue;
      return false;
    }
    if (interactiveSubcommand) continue;
    if (arg === 'resume' || arg === 'fork') { interactiveSubcommand = true; continue; }
    return TRAEX_NONINTERACTIVE_COMMANDS.has(arg);
  }
  return false;
}

/** Claude's bare help/version commands are metadata probes, not the resident
 * interactive CLI. Keep this deliberately narrow: other short-lived helpers
 * are handled by the startup liveness monitor rather than an argv blacklist. */
export function isClaudeMetadataProbeArgv(argv: string[]): boolean {
  return argv.length === 2 && ['--help', '-h', '--version', '-v'].includes(argv[1]!);
}

/**
 * Resolve a CliId from a process's comm + argv. Checks comm first; if the comm
 * belongs to a generic launcher, scan argv for the CLI executable basename.
 */
export function cliIdFromCommArgv(
  comm: string | undefined,
  argv: string[],
  filterCliId?: CliId,
  filterExecutable?: string,
): CliId | undefined {
  if (!comm) return undefined;
  const normalizedComm = comm.startsWith('.') ? comm.slice(1) : comm;
  const customCodexName = customCodexExecutableName(filterCliId, filterExecutable);
  let detected = cliIdForComm(comm, filterCliId, filterExecutable);
  if (!detected && customCodexName !== undefined) {
    // Native processes expose the executable as argv[0]. Generic launchers
    // (node/npx/python/...) may instead carry it deeper in argv. Never scan all
    // argv for an ordinary process: a prompt/argument named like the CLI is not
    // executable identity.
    const candidates = processExecutableArgvSlots(normalizedComm, argv);
    if (candidates.some(arg => !arg.startsWith('-') && executableBasename(arg) === customCodexName)) {
      detected = 'codex';
    }
  } else if (!detected && COMM_ARGV_LAUNCHERS.has(comm)) {
    // MainThread and interpreter names are shared with unrelated programs.
    // Agent Local therefore requires an explicit Cursor filter AND a
    // constrained executable argv slot; never accept its name from a later
    // program argument. `agy-real` follows the same constrained-slot boundary
    // so `node unrelated.js agy-real` never enters `/adopt`. Other
    // long-standing launcher identities are unchanged.
    if (filterCliId === 'cursor' && hasCursorAgentLocalExecutableArgv(comm, argv)) {
      detected = 'cursor';
    } else if (hasAntigravityRealExecutableArgv(comm, argv)) {
      detected = 'antigravity';
    } else {
      for (const arg of argv) {
        if (arg.startsWith('-') || isCursorAgentLocalExecutable(arg) || isAntigravityRealExecutable(arg)) continue;
        const id = cliIdForComm(basename(arg), filterCliId);
        if (id) { detected = id; break; }
      }
    }
  }
  if (!detected) return undefined;
  // Every classifier consumer (tmux, Zellij, Herdr and validation) gets the
  // same Cursor helper boundary. Comm-only BFS and Orca's independent process
  // table apply the same predicate at their own match points.
  if (detected === 'cursor' && isElectronHelperProcessArgv(argv)) return undefined;
  if (filterCliId && detected !== filterCliId) return undefined;
  return detected;
}

// ─── Helpers ─────────────────────────────────────────────────────────────────

/** Minimal shell-escape for tmux targets. */
function shellescape(s: string): string {
  return `'${s.replace(/'/g, "'\\''")}'`;
}

/**
 * 读取进程的 comm 名（不含路径）。Linux 走 /proc/<pid>/comm 快路径；
 * macOS / 其它 Unix 走 `ps -o comm=` 兜底。
 *
 * 注意 macOS 的 `ps -o comm=` 返回完整可执行路径（如 `/usr/local/bin/claude`），
 * 所以这里统一做一次 basename，让上层匹配 CLI_COMM_MAP 的逻辑保持不变。
 * `traecli` 名称有歧义时，用进程已加载的文件核验为 traex / coco；读不到身份
 * 或文件名未知则保持原名，不凭调用方的 CLI 筛选猜测。
 *
 * 返回 undefined 表示进程不存在或读不到。
 */
export function readComm(pid: number): string | undefined {
  if (IS_LINUX) {
    try {
      return resolveTraeAliasComm(pid, readFileSync(`/proc/${pid}/comm`, 'utf-8').trim());
    } catch {
      // 落到下面的 ps 兜底
    }
  }
  try {
    const out = execSync(`ps -o comm= -p ${pid}`, {
      encoding: 'utf-8',
      stdio: ['pipe', 'pipe', 'pipe'],
    }).trim();
    if (!out) return undefined;
    return resolveTraeAliasComm(pid, out.includes('/') ? basename(out) : out);
  } catch {
    return undefined;
  }
}

/**
 * Basename of the executable the pid has LOADED (the kernel image behind the
 * process), distinct from its comm and argv[0]. Linux reads `/proc/<pid>/exe`;
 * when that is unavailable (or on macOS/other Unix) falls back to the first
 * `lsof -d txt` record. Returns undefined when the process is gone or
 * inspection is denied.
 *
 * This is the deterministic identity signal for alias/launcher shapes: a shell
 * wrapper script whose FILE is named `traex` gets comm `traex` on Linux (the
 * shebang process is named after the script basename — measured on 5.15),
 * while its loaded executable is the interpreter (`dash`/`bash`/`node`); the
 * native TRAE binary's loaded image is `traex`. No cache: a pid may be reused.
 */
export function readLoadedExecutableBasename(pid: number): string | undefined {
  let executable: string | undefined;
  if (IS_LINUX) {
    try { executable = readlinkSync(`/proc/${pid}/exe`); } catch { /* fall back to lsof */ }
  }
  if (!executable) {
    try {
      // -F fn: bare -Fn omits the structural `ftxt` field on real lsof
      // (4.95.0 measured; upstream gates every field except `p` behind the
      // selector), so f must be requested explicitly or the strict record
      // check below can never match.
      const out = execFileSync('lsof', ['-n', '-P', '-a', '-p', String(pid), '-d', 'txt', '-F', 'fn'], LSOF_EXEC_OPTIONS);
      // The first text record is the executable, followed by mapped libraries.
      // Never scan later mappings for a familiar basename or another pid.
      const lines = out.split('\n');
      if (lines[0] === `p${pid}` && lines[1] === 'ftxt' && lines[2]?.startsWith('n/')) {
        executable = lines[2].slice(1);
      }
    } catch { /* inspection denied / process exited */ }
  }
  return executable ? basename(executable.replace(/ \(deleted\)$/, '')) : undefined;
}

/** `traecli` is a legacy CoCo alias AND a modern TRAE process title. Only the
 * loaded executable can disambiguate them: argv[0] / the installation symlink
 * can still carry the alias, or can have been retargeted since this pid started.
 * Keep unknown identities on the legacy mapping; never choose a CLI merely
 * because that is what the caller wants. No cache: a pid may be reused. */
function resolveTraeAliasComm(pid: number, comm: string): string {
  if ((comm.startsWith('.') ? comm.slice(1) : comm) !== 'traecli') return comm;
  const name = readLoadedExecutableBasename(pid);
  return name === 'traex' || name === 'coco' ? name : comm;
}

/**
 * 读取进程的工作目录。Linux 走 /proc/<pid>/cwd 软链；
 * macOS / 其它 Unix 走 `lsof -a -d cwd -p <pid> -Fn` 兜底。
 *
 * lsof -Fn 的输出格式：
 *   p<pid>
 *   fcwd
 *   n<path>
 * 这里只解析以 n 开头的那一行。
 *
 * 返回 undefined 表示读不到。
 */
export function readCwd(pid: number): string | undefined {
  if (IS_LINUX) {
    try {
      return readlinkSync(`/proc/${pid}/cwd`);
    } catch {
      // 落到下面的 lsof 兜底
    }
  }
  try {
    const out = execFileSync('lsof', ['-n', '-P', '-a', '-d', 'cwd', '-p', String(pid), '-Fn'], LSOF_EXEC_OPTIONS);
    for (const line of out.split('\n')) {
      if (line.startsWith('n')) return line.slice(1);
    }
    return undefined;
  } catch {
    return undefined;
  }
}

// /proc/stat btime 与 CLK_TCK 在一次 daemon 生命周期内不变，缓存避免每个候选都
// 重复 fork-exec / 读盘。
let cachedBtimeSeconds: number | undefined;
let cachedBtimeRead = false;
function readBootTimeSeconds(): number | undefined {
  if (cachedBtimeRead) return cachedBtimeSeconds;
  cachedBtimeRead = true;
  try {
    const m = readFileSync('/proc/stat', 'utf-8').match(/^btime\s+(\d+)/m);
    cachedBtimeSeconds = m ? Number(m[1]) : undefined;
  } catch {
    cachedBtimeSeconds = undefined;
  }
  return cachedBtimeSeconds;
}

let cachedClkTck: number | undefined;
function clockTicksPerSecond(): number {
  if (cachedClkTck !== undefined) return cachedClkTck;
  try {
    const n = Number(execFileSync('getconf', ['CLK_TCK'], {
      encoding: 'utf-8', stdio: ['ignore', 'pipe', 'ignore'],
    }).trim());
    cachedClkTck = Number.isFinite(n) && n > 0 ? n : 100;
  } catch {
    // 100 是 Linux 上几乎通用的默认值，拿不到 getconf 时用它兜底。
    cachedClkTck = 100;
  }
  return cachedClkTck;
}

/**
 * 进程启动时间（epoch ms），best-effort。让 /adopt 选择卡片能为**任意** CLI 显示
 * 真实运行时长，而不是只有 Claude（Claude 另有 ~/.claude/sessions/<pid>.json 带
 * startedAt）。其它 CLI（cursor/codex/coco…）之前一律落 "未知" 就是因为
 * 这里没有兜底。
 *
 * Linux 走 /proc/<pid>/stat（字段 22 = starttime，单位时钟滴答，自开机起算）+
 * /proc/stat 的 btime；其它 Unix 走 `ps -o lstart=` 解析。读不到返回 undefined。
 */
export function readProcessStartTime(pid: number): number | undefined {
  if (IS_LINUX) {
    try {
      const stat = readFileSync(`/proc/${pid}/stat`, 'utf-8');
      // comm（字段 2）用括号包裹且可能含空格/括号，procStatFieldsAfterComm 在最后一个
      // ')' 之后切分，让后续字段偏移稳定；starttime（字段 22）对应下标 19。
      const afterComm = procStatFieldsAfterComm(stat) ?? [];
      const starttimeTicks = Number(afterComm[PROC_STAT_STARTTIME_INDEX]);
      const btime = readBootTimeSeconds();
      if (Number.isFinite(starttimeTicks) && btime !== undefined) {
        return Math.round((btime + starttimeTicks / clockTicksPerSecond()) * 1000);
      }
    } catch {
      // 落到下面的 ps 兜底
    }
  }
  try {
    const out = execFileSync('ps', ['-o', 'lstart=', '-p', String(pid)], {
      encoding: 'utf-8', stdio: ['ignore', 'pipe', 'ignore'],
      maxBuffer: PROCESS_TABLE_MAX_BUFFER,
    }).trim();
    if (out) {
      const ms = Date.parse(out);
      if (Number.isFinite(ms)) return ms;
    }
  } catch {
    // 进程不存在 / ps 不可用
  }
  return undefined;
}

/**
 * 获取一个进程的直接子进程 PID。
 *
 * 既不能用 GNU `ps --ppid`（BSD ps 不支持长选项），也不能用 `pgrep -P`
 * （macOS BSD pgrep 把 `-P` 当过滤器，要求**必须**搭配一个 pattern 位置参数，
 * 不传 pattern 返回空）。
 *
 * 改成一次 `ps -A -o pid= -o ppid=` 把全表拿回来 JS 端过滤 —— 两个平台
 * 的 ps 都接受这个写法。fork-exec 一次代价可接受，因为 discovery 本身是
 * 低频操作（只在用户 /adopt 时跑一遍）。
 */
export function getChildPids(pid: number): number[] {
  return snapshotChildPids()(pid);
}

/**
 * Read the process table ONCE and answer "children of pid" from that copy.
 * A BFS over a deep launch chain (sandbox launchers stack 7+ levels) calling
 * {@link getChildPids} per node would fork `ps` once per visited process on
 * every retry tick; a snapshot keeps it at one fork per walk. An unreadable
 * table yields no children (same as getChildPids' failure mode).
 */
export function snapshotChildPids(): (pid: number) => number[] {
  const byParent = new Map<number, number[]>();
  try {
    const out = execSync('ps -A -o pid= -o ppid=', {
      encoding: 'utf-8',
      maxBuffer: PROCESS_TABLE_MAX_BUFFER,
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    for (const line of out.split('\n')) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      const parts = trimmed.split(/\s+/);
      if (parts.length < 2) continue;
      const childPid = Number(parts[0]);
      const parentPid = Number(parts[1]);
      if (isNaN(childPid) || isNaN(parentPid)) continue;
      const siblings = byParent.get(parentPid);
      if (siblings) siblings.push(childPid);
      else byParent.set(parentPid, [childPid]);
    }
  } catch {
    // ps unavailable: every lookup answers "no children".
  }
  return pid => [...(byParent.get(pid) ?? [])];
}

/**
 * Recursively search the process tree (up to `maxDepth` levels) for a known CLI binary.
 * Returns { pid, cliId } of the first match, or undefined.
 */
export function findCliProcess(
  rootPid: number,
  maxDepth: number,
  filterCliId?: CliId,
  filterExecutable?: string,
): { pid: number; cliId: CliId; matchedByComm: boolean } | undefined {
  // BFS through the process tree
  let current = [rootPid];

  for (let depth = 0; depth <= maxDepth && current.length > 0; depth++) {
    const next: number[] = [];

    for (const pid of current) {
      const comm = readComm(pid);
      if (comm) {
        const commCliId = cliIdForComm(comm, filterCliId, filterExecutable);
        const cliId = cliIdFromCommArgv(comm, readCmdline(pid), filterCliId, filterExecutable);
        if (cliId) return { pid, cliId, matchedByComm: commCliId === cliId };
      }
      next.push(...getChildPids(pid));
    }

    current = next;
  }

  return undefined;
}

/** Verify a specific pid is still a matching CLI within the pane process tree.
 * Unlike findCliProcess, this does not stop at an argv-matched launcher. */
function hasCliProcess(
  rootPid: number,
  expectedPid: number,
  maxDepth: number,
  filterCliId?: CliId,
  filterExecutable?: string,
): boolean {
  let frontier = [rootPid];
  const seen = new Set<number>();

  for (let depth = 0; depth <= maxDepth && frontier.length > 0; depth++) {
    const next: number[] = [];
    for (const pid of frontier) {
      if (seen.has(pid)) continue;
      seen.add(pid);
      if (pid === expectedPid) {
        const comm = readComm(pid);
        return comm !== undefined
          && cliIdFromCommArgv(comm, readCmdline(pid), filterCliId, filterExecutable) !== undefined;
      }
      next.push(...getChildPids(pid));
    }
    frontier = next;
  }

  return false;
}

/**
 * How deep the Codex ownership search descends below its launch root. Under the
 * network-policy sandbox the CLI sits 7 levels below the session-scope sh (8
 * below an OSC relay); see the measured chain in traex-leaf-pid.ts. An npm
 * install adds its Node launcher on top of that.
 */
export const CODEX_LEAF_SEARCH_DEPTH = 16;

/**
 * Resolve the REAL CLI pid spawned underneath a wrapperCli launcher
 * (e.g. `aiden x claude`, where the launcher forks real Claude Code as a child).
 *
 * The worker's `backend.getChildPid()` returns the LAUNCHER's pid, but it's the
 * forked child — not the launcher — that writes `~/.claude/sessions/<pid>.json`
 * and owns the transcript jsonl. Tracking the launcher pid therefore breaks
 * session-id discovery and leaves the JSONL bridge watching a path the real CLI
 * never writes. This walks the launcher's DESCENDANTS to find the actual CLI.
 *
 * Executable matching is normally by process `comm`, not by searching argv: the
 * launcher's own argv carries the target name as a literal token
 * (`aiden x claude` → "claude" is in argv), so unrestricted argv-scanning could
 * misidentify a wrapper as the CLI. The one narrow exception is Cursor Agent
 * Local under MainThread, matched only against constrained executable argv
 * slots. Other real CLI processes have the binary as their comm
 * (`claude`, `codex`, …); the launcher's comm is its own (`node`/`aiden`). Codex
 * additionally excludes noninteractive commands such as `debug models`.
 *
 * BFS starts at the launcher's children (never the launcher node) and returns
 * the shallowest descendant recognized as `targetCliId`, or null if none exists
 * yet — the launcher may not have forked the CLI at call time, so callers retry.
 */
export function findLaunchedCliPid(
  launcherPid: number,
  targetCliId: CliId,
  maxDepth = 6,
  // Injectable process probes (defaults hit the real OS); tests pass fakes.
  probes: {
    childrenOf?: (pid: number) => number[];
    commOf?: (pid: number) => string | undefined;
    cmdlineOf?: (pid: number) => string[];
    isZombie?: (pid: number) => boolean;
    /** A matching process to traverse rather than return as the CLI leaf. */
    isPersistentWrapper?: (pid: number, comm: string) => boolean;
    /** A matching candidate whose executable identity is unknown: prune its
     * subtree instead of trusting it or a same-comm descendant. */
    isUnknownWrapper?: (pid: number, comm: string) => boolean;
    /** Refuse to choose between multiple matching candidates at the same BFS
     * depth. Used by external launch wrappers where no install identity proves
     * which same-comm process is the long-lived CLI. */
    rejectAmbiguousMatches?: boolean;
  } = {},
  filterExecutable?: string,
): number | null {
  return findLaunchedCliPidWithUnknownState(
    launcherPid, targetCliId, maxDepth, probes, filterExecutable,
    { sawUnknownMatch: false, sawAmbiguousMatch: false },
  );
}

function findLaunchedCliPidWithUnknownState(
  launcherPid: number,
  targetCliId: CliId,
  maxDepth: number,
  probes: NonNullable<Parameters<typeof findLaunchedCliPid>[3]>,
  filterExecutable: string | undefined,
  unknownState: { sawUnknownMatch: boolean; sawAmbiguousMatch: boolean },
): number | null {
  const childrenOf = probes.childrenOf ?? getChildPids;
  const commOf = probes.commOf ?? readComm;
  const cmdlineOf = probes.cmdlineOf ?? (pid => readCmdline(pid, { exact: true }));
  const isZombie = probes.isZombie ?? isZombieProcess;
  let frontier = childrenOf(launcherPid);
  const seen = new Set<number>([launcherPid]);
  for (let depth = 0; depth < maxDepth && frontier.length > 0; depth++) {
    const next: number[] = [];
    let deferredMatch: number | null = null;
    let nestedMatch: number | null = null;
    let directMatches = 0;
    for (const pid of frontier) {
      if (seen.has(pid)) continue;
      seen.add(pid);
      const comm = commOf(pid);
      const cursorArgv = targetCliId === 'cursor' && comm ? cmdlineOf(pid) : undefined;
      const matchesByComm = !!comm && cliIdForComm(comm, targetCliId, filterExecutable) === targetCliId;
      const matchesCursorLocalArgv = targetCliId === 'cursor' && comm === 'MainThread'
        && cursorArgv !== undefined && hasCursorAgentLocalExecutableArgv(comm, cursorArgv);
      if (comm && (matchesByComm || matchesCursorLocalArgv)
        && !(cursorArgv && isElectronHelperProcessArgv(cursorArgv))) {
        if (targetCliId === 'codex'
          && (isZombie(pid) || isNonInteractiveCodexArgv(cmdlineOf(pid)))) continue;
        if (targetCliId === 'traex'
          && (isZombie(pid) || isNonInteractiveTraexArgv(cmdlineOf(pid)))) continue;
        if (probes.isUnknownWrapper?.(pid, comm)) {
          // An unidentified wrapper may hide the real CLI in its pruned subtree.
          // Do not let a same-level helper become the fallback merely because
          // wrapper evidence is temporarily unreadable; retry the whole search.
          unknownState.sawUnknownMatch = true;
          continue;
        }
        if (probes.isPersistentWrapper?.(pid, comm)) {
          // Exhaust a proven wrapper's subtree before accepting a same-level
          // helper sibling. Keep the global depth budget; a null result lets the
          // deferred sibling serve as fallback without scanning this tree twice.
          const nested = findLaunchedCliPidWithUnknownState(
            pid, targetCliId, maxDepth - depth - 1, probes, filterExecutable, unknownState,
          );
          // A nested result is only usable after the whole level was scanned:
          // a later unknown sibling invalidates it just like an earlier one.
          if (nestedMatch === null && nested) nestedMatch = nested;
          continue;
        }
        // Do not let sibling order decide whether a later wrapper at this depth
        // gets to produce its real CLI first. Without a wrapper, the first match
        // is returned after this level exactly as before.
        directMatches++;
        if (deferredMatch === null) deferredMatch = pid;
        continue;
      }
      next.push(...childrenOf(pid));
    }
    if (probes.rejectAmbiguousMatches && directMatches > 1) unknownState.sawAmbiguousMatch = true;
    if (!unknownState.sawUnknownMatch && !unknownState.sawAmbiguousMatch) {
      if (nestedMatch !== null) return nestedMatch;
      if (deferredMatch !== null) return deferredMatch;
    }
    if (unknownState.sawAmbiguousMatch) return null;
    frontier = next;
  }
  return null;
}

/**
 * Guard for the async wrapperCli pid-resolver retry. The retry closure starts
 * for ONE spawn and captures that spawn's `backendAtSpawn` instance + the
 * launcher pid it observed. A worker restart (CLI crash → in-worker respawn)
 * during the ~6s retry window tears down the backend and forks a NEW launcher,
 * so a stale tick must NOT apply its result — doing so would overwrite the NEW
 * session's `backend.cliPid` / global `bridgeCliPid` with a pid resolved from
 * the OLD launcher tree, mis-pointing the new session's bridge + discovery.
 *
 * A tick may apply only when (a) the backend instance is still the very one the
 * retry was scheduled for (respawn replaces it: `backend = null` then a fresh
 * object), and (b) that backend's current child pid is still the captured
 * launcher pid (defends against a same-instance pane-child change / pid reuse).
 */
export function launcherRetryStillValid(
  currentBackend: unknown,
  backendAtSpawn: unknown,
  currentChildPid: number | null | undefined,
  launcherPid: number,
): boolean {
  if (!currentBackend) return false;
  if (currentBackend !== backendAtSpawn) return false;
  return currentChildPid === launcherPid;
}

export interface WrapperRealPidResolveDeps {
  /** Find the real CLI descendant pid under the launcher (null until forked). */
  findRealPid: (launcherPid: number) => number | null;
  /** Current backend instance (identity-compared against the spawn snapshot). */
  getBackend: () => unknown;
  /** Backend's current child pid (the launcher while unchanged). */
  getChildPid: () => number | null | undefined;
  /** Apply the resolved real pid. Return false when publication failed and
   * should be retried; void preserves the legacy stop-after-success behavior. */
  applyRealPid: (realPid: number) => unknown;
  /** Timer scheduler (injectable for tests). */
  schedule: (fn: () => void, ms: number) => void;
  /** Optional startup-window liveness check after a successful apply. While it
   * returns true, keep the bounded timer alive without rescanning; when it
   * returns false, discard that choice and resolve again. This recovers from a
   * short-lived helper that matched the CLI comm before the interactive leaf. */
  isAppliedPidValid?: (realPid: number) => boolean;
  /** When the launcher pid is itself the CLI leaf (e.g. a direct native
   *  install, not a wrapper), descendant discovery can never find anything
   *  realer: stop polling immediately instead of rescanning the tree on every
   *  tick. */
  isDirectLeaf?: (launcherPid: number) => boolean;
  /** Classify the launcher once per tick. Unknown skips only this tick, direct
   *  stops discovery, and wrapper permits descendant resolution. */
  classifyLauncher?: (launcherPid: number) => 'direct' | 'unknown' | 'wrapper' | undefined;
  intervalMs?: number;
  maxAttempts?: number;
  /** Optional wall-clock budget measured from scheduling, including time spent
   * inside synchronous probes and discovery. Undefined preserves attempt-only
   * retries. An in-flight synchronous callback may finish, but once the budget
   * is exceeded no further discovery, publication or timer is started. */
  maxElapsedMs?: number;
  /** Clock paired with maxElapsedMs; injectable alongside the timer scheduler. */
  now?: () => number;
}

/** Create an opt-in elapsed-time fence shared by PID retry loops. The budget
 * starts at creation and uses `>` so a fast tick exactly at the deadline can
 * finish. Undefined disables time-based expiry and preserves attempt-only
 * behavior. An in-flight synchronous callback is never interrupted. */
export function createElapsedDeadline(maxElapsedMs: number | undefined, now: () => number = Date.now): () => boolean {
  const startedAt = now();
  return () => maxElapsedMs !== undefined && now() - startedAt > maxElapsedMs;
}

/**
 * Drive the wrapperCli real-CLI-pid resolution as a bounded retry loop. Shared
 * by BOTH worker spawn paths — the synchronous one (tmux/pty, where
 * getChildPid() is the launcher immediately) and the late-pid fallback (zellij,
 * where getChildPid() is null at spawn and only resolves to the launcher
 * asynchronously). Either way the launcher forks the real CLI a beat later, so
 * we poll until findRealPid returns a descendant, then rewire.
 *
 * Every tick is gated by launcherRetryStillValid: a worker restart that swapped
 * the backend (or changed its child pid) aborts the loop so a stale resolution
 * can't clobber the new session's bridge/discovery.
 */
export function scheduleWrapperRealCliPid(launcherPid: number, deps: WrapperRealPidResolveDeps): void {
  const backendAtSpawn = deps.getBackend();
  const intervalMs = deps.intervalMs ?? 200;
  const maxAttempts = deps.maxAttempts ?? 30;
  const expired = createElapsedDeadline(deps.maxElapsedMs, deps.now);
  let attempts = 0;
  let appliedPid: number | undefined;
  const retry = () => {
    attempts++;
    if (attempts < maxAttempts && !expired()) deps.schedule(tick, intervalMs);
  };
  const tick = () => {
    if (expired()) return;
    if (!launcherRetryStillValid(deps.getBackend(), backendAtSpawn, deps.getChildPid(), launcherPid)) return;
    const role = deps.classifyLauncher?.(launcherPid);
    if (role === 'unknown') { retry(); return; }
    if (role === 'direct' || (role === undefined && deps.isDirectLeaf?.(launcherPid))) return;
    if (appliedPid !== undefined) {
      if (deps.isAppliedPidValid?.(appliedPid)) { retry(); return; }
      appliedPid = undefined;
    }
    // A synchronous stable-pane probe can consume most of the budget. Do not
    // start (or publish) discovery after it returns past the deadline.
    if (expired()) return;
    const realPid = deps.findRealPid(launcherPid);
    if (expired()) return;
    if (realPid && realPid !== launcherPid) {
      const applied = deps.applyRealPid(realPid);
      if (applied !== false && deps.isAppliedPidValid) appliedPid = realPid;
      if (applied === false || appliedPid !== undefined) retry();
      return;
    }
    retry();
  };
  deps.schedule(tick, intervalMs);
}

export { readClaudeSessionMeta } from '../services/claude-transcript.js';


function realpathMaybe(path: string): string {
  try { return realpathSync(path); } catch { return path; }
}

export function findUniqueClaudeSessionByCwd(cwd: string): { sessionId?: string; startedAt?: number } | undefined {
  let names: string[];
  try {
    names = readdirSync(join(homedir(), '.claude', 'sessions'));
  } catch {
    return undefined;
  }
  const wanted = realpathMaybe(cwd);
  const matches: Array<{ sessionId?: string; startedAt?: number; updatedAt?: number }> = [];
  for (const name of names) {
    if (!name.endsWith('.json')) continue;
    try {
      const raw = readFileSync(join(homedir(), '.claude', 'sessions', name), 'utf-8');
      const data = JSON.parse(raw) as Record<string, unknown>;
      if (typeof data.cwd !== 'string') continue;
      if (realpathMaybe(data.cwd) !== wanted) continue;
      const sessionId = typeof data.sessionId === 'string' ? data.sessionId : undefined;
      if (!sessionId) continue;
      matches.push({
        sessionId,
        startedAt: typeof data.startedAt === 'number' ? data.startedAt : undefined,
        updatedAt: typeof data.updatedAt === 'number' ? data.updatedAt : undefined,
      });
    } catch {
      // Ignore malformed or concurrently rewritten metadata files.
    }
  }
  if (matches.length !== 1) return undefined;
  return matches[0];
}

/**
 * Get pane dimensions via tmux display command.
 * Returns { cols, rows } or undefined on failure.
 */
function getPaneDimensions(tmuxTarget: string): { cols: number; rows: number } | undefined {
  try {
    const out = execSync(
      `tmux display -t ${shellescape(tmuxTarget)} -p '#{pane_width} #{pane_height}'`,
      { encoding: 'utf-8', stdio: ['pipe', 'pipe', 'pipe'], env: tmuxEnv() },
    ).trim();
    const [colsStr, rowsStr] = out.split(' ');
    const cols = Number(colsStr);
    const rows = Number(rowsStr);
    if (isNaN(cols) || isNaN(rows)) return undefined;
    return { cols, rows };
  } catch {
    return undefined;
  }
}

type HerdrJsonResult = { ok: true; value: any | undefined } | { ok: false };

function tryHerdrJson(args: string[], opts?: { timeout?: number }): HerdrJsonResult {
  try {
    const out = execFileSync(herdrExecutable(), args, {
      encoding: 'utf-8',
      stdio: ['ignore', 'pipe', 'pipe'],
      timeout: opts?.timeout ?? 5000,
      maxBuffer: 16 * 1024 * 1024,
    }).trim();
    return { ok: true, value: out ? JSON.parse(out) : undefined };
  } catch {
    return { ok: false };
  }
}

function herdrJson(args: string[], opts?: { timeout?: number }): any | undefined {
  const result = tryHerdrJson(args, opts);
  return result.ok ? result.value : undefined;
}

function extractHerdrSessions(raw: any): any[] {
  const sessions = raw?.sessions ?? raw?.result?.sessions;
  return Array.isArray(sessions) ? sessions : [];
}

function extractHerdrAgents(raw: any): any[] {
  const agents = raw?.result?.agents;
  return Array.isArray(agents) ? agents : [];
}

function extractHerdrPanes(raw: any): any[] {
  const panes = raw?.result?.panes;
  return Array.isArray(panes) ? panes : [];
}

function herdrPaneCliProcess(
  raw: any,
  filterCliId?: CliId,
  expectedPid?: number,
  filterExecutable?: string,
): { pid: number; cliId: CliId; cwd?: string } | undefined {
  const info = raw?.result?.process_info;
  const processes = Array.isArray(info?.foreground_processes) ? info.foreground_processes : [];
  for (const proc of processes) {
    const argv = Array.isArray(proc?.argv) ? proc.argv.filter((v: unknown): v is string => typeof v === 'string') : [];
    // Herdr 0.7.5 process-info may expose only `argv0` for a foreground
    // launcher (`name:"node", argv0:"pi"`). Treat it as argv evidence so
    // adopt revalidation agrees with agent-list discovery instead of falsely
    // reporting a live Pi pane as exited.
    const argv0 = typeof proc?.argv0 === 'string' ? proc.argv0 : undefined;
    const effectiveArgv = argv.length > 0 ? argv : argv0 ? [argv0] : [];
    const pid = Number(proc?.pid);
    const pidMatches = Number.isInteger(pid) && pid > 0 && (!expectedPid || pid === expectedPid);
    let cliId = cliIdFromCommArgv(
      typeof proc?.name === 'string' ? proc.name : undefined,
      effectiveArgv,
      filterCliId,
      filterExecutable,
    );
    // Herdr's `name` is the basename of the RESOLVED executable, so a CLI shipped
    // as a version-named binary behind a stable symlink reports the version, not
    // the CLI name — Claude Code 2.x installs `~/.local/bin/claude` as a symlink
    // to `~/.local/share/claude/versions/2.1.224`, and herdr reports
    // `name:"2.1.224"` for it. No CLI_COMM_MAP entry matches that, and the argv
    // fallback only fires for COMM_ARGV_LAUNCHERS (node/python/…), so the
    // `argv:["claude"]` sitting right beside it is never consulted. Discovery
    // still lists the pane (agent-list reports `agent:"claude"`) while adopt
    // revalidation resolves nothing → the pane is wrongly reported as exited.
    // Our own readComm goes through /proc/<pid>/comm (Linux) or `ps -o comm=`
    // (macOS), both of which keep the symlink name, so retry with it.
    if (!cliId && pidMatches) {
      const comm = readComm(pid);
      if (comm) cliId = cliIdFromCommArgv(comm, effectiveArgv, filterCliId, filterExecutable);
    }
    if (cliId && pidMatches) {
      return { pid, cliId, cwd: typeof proc?.cwd === 'string' ? proc.cwd : undefined };
    }
  }
  return undefined;
}

function herdrAgentCliId(agent: any, filterCliId?: CliId, filterExecutable?: string): CliId | undefined {
  const name = typeof agent?.agent === 'string' ? basename(agent.agent) : '';
  return name ? cliIdForComm(name, filterCliId, filterExecutable) : undefined;
}

const HERDR_SESSION_UUID_RE = /(?:^|_)([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})(?:\.jsonl)?$/i;

/** Herdr integrations expose the authoritative resumed CLI session in
 * `agent_session`. Pi does not keep its JSONL fd open, so pid/lsof discovery
 * cannot recover this path on macOS; use Herdr's own binding instead. */
function herdrAgentSessionId(agent: any): string | undefined {
  const value = typeof agent?.agent_session?.value === 'string'
    ? agent.agent_session.value
    : undefined;
  if (!value) return undefined;
  return HERDR_SESSION_UUID_RE.exec(value)?.[1];
}

/** Live display name for a TraeX pane: its native thread title from the state
 * DB — already origin-filtered by readTraexThreadTitle, so a botmux-spawned
 * thread yields undefined (cwd basename) instead of its Lark envelope — cleaned
 * with the same one-line / no-tag policy as herdr titles. Exported for the
 * zellij discovery path. */
export function traexLiveTitle(sessionId: string | undefined): string | undefined {
  return sessionId ? cleanLiveAdoptTitle(readTraexThreadTitle(sessionId)) : undefined;
}

/** The Claude terminal title unless it is generic (`Claude Code`, the CLI
 * display name, the herdr agent kind) or path-like. Other CLIs' terminal titles
 * have no known shape, so they never contribute. */
function claudeTerminalTitle(terminalTitle: unknown, cliId: CliId, agentKind: unknown): string | undefined {
  if (cliId !== 'claude-code') return undefined;
  const title = cleanLiveAdoptTitle(terminalTitle);
  if (!title || title.startsWith('/') || title.startsWith('~')) return undefined;
  const generic = ['claude code', CLI_DISPLAY_NAMES[cliId].toLowerCase()];
  if (typeof agentKind === 'string') generic.push(agentKind.toLowerCase());
  return generic.includes(title.toLowerCase()) ? undefined : title;
}

/** Whether discovery can produce a native title for a live pane of this CLI
 * (Claude: terminal title; TraeX: thread title). The single list of such CLIs:
 * herdrLiveTitleFields looks one up only for them, and the /adopt card names an
 * untitled pane of any other CLI after its directory instead. */
export function hasNativeLiveTitle(cliId: CliId): boolean {
  return cliId === 'claude-code' || cliId === 'traex';
}

/** Display fields for a herdr pane: the manual pane label (any CLI), the native
 * title (Claude terminal title; TraeX thread title, only looked up when no label
 * would win over it) and `title` = label ?? native title. Missing fields (older
 * herdr) → no keys, and callers fall back to the cwd basename. */
function herdrLiveTitleFields(
  label: unknown,
  terminalTitle: unknown,
  cliId: CliId,
  agentKind: unknown,
  sessionId: string | undefined,
): Pick<AdoptableSession, 'title' | 'herdrPaneLabel' | 'herdrNativeTitle'> {
  const paneLabel = cleanLiveAdoptTitle(label);
  const nativeTitle = hasNativeLiveTitle(cliId)
    ? claudeTerminalTitle(terminalTitle, cliId, agentKind)
      ?? (!paneLabel && cliId === 'traex' ? traexLiveTitle(sessionId) : undefined)
    : undefined;
  const title = paneLabel ?? nativeTitle;
  return {
    ...(title ? { title } : {}),
    ...(paneLabel ? { herdrPaneLabel: paneLabel } : {}),
    ...(nativeTitle ? { herdrNativeTitle: nativeTitle } : {}),
  };
}

function herdrIdField(value: unknown): string | undefined {
  return typeof value === 'string' && value ? value : undefined;
}

function discoverHerdrAdoptableSessions(filterCliId?: CliId, filterExecutable?: string): AdoptableSession[] {
  const rawSessions = herdrJson(['session', 'list', '--json']);
  const sessions = extractHerdrSessions(rawSessions).filter((s: any) => {
    const name = typeof s?.name === 'string' ? s.name : '';
    return name && s?.running === true && !name.startsWith('bmx-');
  });
  const results: AdoptableSession[] = [];
  for (const session of sessions) {
    const sessionName = session.name as string;
    const rawAgents = herdrJson(['--session', sessionName, 'agent', 'list']);
    // `agent list` carries no pane label, so list panes up front: the same
    // single call feeds agent-row titles and the supplement pass below.
    const panes = extractHerdrPanes(herdrJson(['--session', sessionName, 'pane', 'list']));
    const paneById = new Map<string, any>();
    for (const pane of panes) {
      if (typeof pane?.pane_id === 'string') paneById.set(pane.pane_id, pane);
    }
    const discoveredPaneIds = new Set<string>();
    for (const agent of extractHerdrAgents(rawAgents)) {
      const cliId = herdrAgentCliId(agent, filterCliId, filterExecutable);
      if (!cliId) continue;
      if (filterCliId && cliId !== filterCliId) continue;
      const cwd = typeof agent?.cwd === 'string' ? agent.cwd : undefined;
      const paneId = typeof agent?.pane_id === 'string' ? agent.pane_id : undefined;
      const terminalId = typeof agent?.terminal_id === 'string' ? agent.terminal_id : undefined;
      const agentName = typeof agent?.name === 'string' && agent.name
        ? agent.name
        : typeof agent?.agent === 'string' ? agent.agent : undefined;
      if (!cwd || !paneId) continue;
      // `agent list` identifies the CLI kind but does not expose its pid. Probe
      // the pane as well: structured adopt bridges (Pi/Codex/TraeX/...) need the
      // real pid to bind the exact transcript. Without it the terminal can show
      // `working`, yet no final reply is emitted because the worker has no
      // session id or pid from which to resolve the JSONL.
      const rawInfo = herdrJson(['--session', sessionName, 'pane', 'process-info', '--pane', paneId]);
      const process = herdrPaneCliProcess(rawInfo, cliId, undefined, filterExecutable);
      const cliPid = process?.pid;
      let sessionId = herdrAgentSessionId(agent);
      if (!sessionId && cliPid) {
        if (cliId === 'traex') sessionId = findTraexRolloutByPid(cliPid)?.cliSessionId;
        else if (cliId === 'codex') sessionId = findCodexRolloutByPid(cliPid)?.cliSessionId;
        else if (cliId === 'coco') sessionId = findCocoSessionByPid(cliPid)?.sessionId;
      }
      const claudeMeta = cliId === 'claude-code'
        ? (cliPid ? readClaudeSessionMeta(cliPid) : undefined) ?? findUniqueClaudeSessionByCwd(cwd)
        : undefined;
      const grid = herdrPaneGrid(rawInfo);
      const pane = paneById.get(paneId);
      const workspaceId = herdrIdField(agent?.workspace_id) ?? herdrIdField(pane?.workspace_id);
      const tabId = herdrIdField(agent?.tab_id) ?? herdrIdField(pane?.tab_id);
      const titleFields = herdrLiveTitleFields(
        pane?.label,
        typeof agent?.terminal_title_stripped === 'string' ? agent.terminal_title_stripped : pane?.terminal_title_stripped,
        cliId,
        agent?.agent,
        sessionId,
      );
      discoveredPaneIds.add(paneId);
      results.push({
        source: 'herdr',
        herdrSessionName: sessionName,
        herdrTarget: paneId,
        herdrPaneId: paneId,
        herdrAgentName: agentName,
        herdrTerminalId: terminalId,
        cliPid,
        cliId,
        sessionId: sessionId ?? claudeMeta?.sessionId,
        cwd,
        startedAt: claudeMeta?.startedAt ?? (cliPid ? readProcessStartTime(cliPid) : undefined),
        // Herdr's CLI reports no terminal width; the pane PTY is the source.
        paneCols: grid?.cols ?? 200,
        paneRows: grid?.rows ?? 50,
        ...(workspaceId ? { herdrWorkspaceId: workspaceId } : {}),
        ...(tabId ? { herdrTabId: tabId } : {}),
        ...titleFields,
      });
    }

    // TraeX can be a real foreground CLI while Herdr still reports the pane as
    // agent_status=unknown (its hook integration has not emitted state yet).
    // Supplement agent-list discovery from pane process-info so such live CLIs
    // remain adoptable; plain shell panes naturally fail cliId detection.
    for (const pane of panes) {
      const paneId = typeof pane?.pane_id === 'string' ? pane.pane_id : undefined;
      if (!paneId || discoveredPaneIds.has(paneId)) continue;
      const rawInfo = herdrJson(['--session', sessionName, 'pane', 'process-info', '--pane', paneId]);
      const process = herdrPaneCliProcess(rawInfo, filterCliId, undefined, filterExecutable);
      if (!process) continue;
      const cwd = process.cwd
        ?? (typeof pane?.foreground_cwd === 'string' ? pane.foreground_cwd : undefined)
        ?? (typeof pane?.cwd === 'string' ? pane.cwd : undefined);
      if (!cwd) continue;
      let sessionId: string | undefined;
      if (process.cliId === 'traex') sessionId = findTraexRolloutByPid(process.pid)?.cliSessionId;
      else if (process.cliId === 'codex') sessionId = findCodexRolloutByPid(process.pid)?.cliSessionId;
      else if (process.cliId === 'coco') sessionId = findCocoSessionByPid(process.pid)?.sessionId;
      const claudeMeta = process.cliId === 'claude-code' ? readClaudeSessionMeta(process.pid) : undefined;
      const grid = herdrPaneGrid(rawInfo);
      const workspaceId = herdrIdField(pane?.workspace_id);
      const tabId = herdrIdField(pane?.tab_id);
      const titleFields = herdrLiveTitleFields(pane?.label, pane?.terminal_title_stripped, process.cliId, pane?.agent, sessionId);
      results.push({
        source: 'herdr',
        herdrSessionName: sessionName,
        herdrTarget: paneId,
        herdrPaneId: paneId,
        herdrAgentName: process.cliId,
        herdrTerminalId: typeof pane?.terminal_id === 'string' ? pane.terminal_id : undefined,
        cliPid: process.pid,
        cliId: process.cliId,
        sessionId: sessionId ?? claudeMeta?.sessionId,
        cwd,
        startedAt: claudeMeta?.startedAt ?? readProcessStartTime(process.pid),
        paneCols: grid?.cols ?? 200,
        paneRows: grid?.rows ?? 50,
        ...(workspaceId ? { herdrWorkspaceId: workspaceId } : {}),
        ...(tabId ? { herdrTabId: tabId } : {}),
        ...titleFields,
      });
    }
  }
  return results;
}

export function adoptTargetLabel(target: AdoptableSession | OrcaAdoptableSession | NonNullable<import('./types.js').DaemonSession['adoptedFrom']>): string {
  if (target.source === 'orca') {
    return `orca:${target.orcaTerminalTitle || target.orcaTerminalHandle || '?'}`;
  }
  if (target.source === 'herdr') {
    const sessionName = target.herdrSessionName ?? 'herdr';
    const pane = target.herdrPaneId ?? target.herdrTarget ?? target.herdrAgentName ?? 'agent';
    return `${sessionName}:${pane}`;
  }
  if ('zellijPaneId' in target && target.zellijPaneId) {
    return `${target.zellijSession ?? 'zellij'}/${target.zellijPaneId}`;
  }
  return target.tmuxTarget ?? 'tmux';
}

export function adoptTargetKey(target: AdoptableSession): string {
  if (target.source === 'herdr') return `herdr:${target.herdrSessionName}:${target.herdrPaneId ?? target.herdrTarget}`;
  return `tmux:${target.tmuxTarget}:${target.cliPid}`;
}

/** Remove Herdr agents that already have an active Botmux owner. Orphaned
 * managed agents remain adoptable, but two live workers must never share one
 * pane. Matching uses the persisted host + managed agent identity. */
export function excludeOwnedHerdrAdoptTargets(
  candidates: readonly AdoptableSession[],
  ownedTargets: readonly { sessionName: string; agentName: string }[],
): AdoptableSession[] {
  const owned = new Set(ownedTargets.map(target => `${target.sessionName}\0${target.agentName}`));
  return candidates.filter(candidate => {
    if (candidate.source !== 'herdr' || !candidate.herdrSessionName || !candidate.herdrAgentName) return true;
    return !owned.has(`${candidate.herdrSessionName}\0${candidate.herdrAgentName}`);
  });
}


/**
 * 把单个 tmux pane 解析成一条可 adopt 的会话，解析不出来就返回 undefined。
 *
 * 这是 `discoverAdoptableSessions` 每 pane 循环体的原样抽取，目的是让「扫全部
 * pane」和「只解析某一个 pane」共用同一份判定逻辑 —— 包括 `bmx-*` 跳过、
 * `filterCliId` 过滤、codex launcher 跟随。两条路径必须永远同构，否则快路径会
 * 绕开 CLI 过滤，成为把 bot 切到别的 agent 实现的口子。
 */
function resolveAdoptableSessionForPane(
  tmuxTarget: string,
  panePid: number,
  filterCliId?: CliId,
  filterExecutable?: string,
): AdoptableSession | undefined {
  // 2. Filter out bmx-* sessions
  const sessionName = tmuxTarget.split(':')[0];
  if (sessionName?.startsWith('bmx-')) return undefined;

  // 3. Recursively search process tree for known CLI binaries (up to 3 levels)
  const match = findCliProcess(panePid, 3, filterCliId, filterExecutable);
  if (!match) return undefined;

  // 3b. Filter by CLI type if requested
  if (filterCliId && match.cliId !== filterCliId) return undefined;

  // If the match came from an argv scan on a COMM_ARGV_LAUNCHER
  // (node/ttadk/aiden/python… — matchedByComm=false), the matched pid is
  // the LAUNCHER, not the CLI. The real CLI is a descendant that writes the
  // session state / owns the transcript (e.g. claude keys
  // ~/.claude/sessions/<pid>.json to the child, not the wrapper), so
  // reading meta off the launcher pid misses it and leaves sessionId
  // undefined → no bridgeJsonlPath → adopted claude's replies never reach
  // Lark. findLaunchedCliPid searches the launcher's descendants for the actual
  // CLI binary, excluding Electron helpers. When none exists yet (or this
  // process legitimately IS the CLI running under a launcher comm, e.g. a
  // node-based CLI with no renamed process title), fall back to match.pid.
  //
  // matchedByComm=true means comm already named the CLI (`claude`/`codex`/…)
  // — that process IS the selected CLI and may legitimately have another
  // instance of the same CLI deeper in its tree, so never follow it.
  const cliPid = !match.matchedByComm
    ? (findLaunchedCliPid(match.pid, match.cliId, 6, {}, filterExecutable) ?? match.pid)
    : match.pid;

  // 4. Read CLI working directory (Linux: /proc; macOS: lsof)
  const cwd = readCwd(cliPid);
  if (!cwd) return undefined;

  // 5. Try to read CLI session metadata
  let sessionId: string | undefined;
  let title: string | undefined;
  let startedAt: number | undefined;
  if (match.cliId === 'claude-code') {
    const meta = readClaudeSessionMeta(cliPid);
    if (meta) {
      sessionId = meta.sessionId;
      startedAt = meta.startedAt;
    }
  } else if (match.cliId === 'codex') {
    // Codex has no per-pid state file — bind via the native process's open
    // rollout fd. Missing is acceptable: the worker keeps polling cliPid
    // and attaches when the first post-adopt turn creates/opens the file.
    const rollout = findCodexRolloutByPid(cliPid);
    if (rollout) sessionId = rollout.cliSessionId;
  } else if (match.cliId === 'coco') {
    // CoCo: probe /proc/<pid>/fd for an open file under the session dir
    // (session.log / traces.jsonl). events.jsonl itself is opened-written-
    // closed per event so it's not reliable on its own. Worker-side
    // re-probes too, so undefined here is acceptable.
    const cocoSession = findCocoSessionByPid(cliPid);
    if (cocoSession) sessionId = cocoSession.sessionId;
  } else if (match.cliId === 'traex') {
    // TRAE: same open-rollout-fd probe as Codex, with a TRAE-specific
    // path matcher (~/.trae/cli/sessions/...). Worker-side re-probes by
    // pid as a fallback, so undefined here is acceptable.
    const rollout = findTraexRolloutByPid(cliPid);
    if (rollout) {
      sessionId = rollout.cliSessionId;
      title = traexLiveTitle(sessionId);
    }
  }

  // 5b. Fall back to the CLI process's own start time for uptime. Without
  // this only Claude (which has a session JSON with startedAt) shows a real
  // uptime; every other CLI — cursor/codex/coco… — rendered "未知".
  if (startedAt === undefined) {
    startedAt = readProcessStartTime(cliPid);
  }

  // 6. Get pane dimensions
  const dims = getPaneDimensions(tmuxTarget);
  if (!dims) return undefined;

  return {
    source: 'tmux',
    tmuxTarget,
    panePid,
    cliPid,
    cliId: match.cliId,
    sessionId,
    cwd,
    startedAt,
    paneCols: dims.cols,
    paneRows: dims.rows,
    ...(title ? { title } : {}),
  };
}

// ─── Public API ──────────────────────────────────────────────────────────────

/**
 * 只解析指定的那一个 tmux pane，不扫全机。
 *
 * 用在「用户已经从 /adopt 卡片里选好了目标」这种场景：卡片 option 里带着 tmux
 * 地址，没必要为了拿到 cwd / 尺寸 / sessionId 再把所有 pane 重扫一遍。全量扫描
 * 要对每个 pane 走进程树、且树里每个节点都拉一次全量 `ps`，pane 一多就是数秒级
 * 同步阻塞（本机 31 个 pane 实测 5.4s）；而飞书卡片回调只有 3s 预算，超了用户就
 * 会看到「目标回调服务超时未响应」。
 *
 * `filterCliId` 语义与 `discoverAdoptableSessions` 完全一致，调用方必须原样传入
 * 同一个值 —— 卡片 option 是用户可控输入，丢掉过滤等于允许把 bot 切到别的 CLI。
 *
 * ⚠️ `tmux display -t` 是**模糊解析**，且失败时不报错。实测（tmux 3.6a）：
 *   请求 `nonexist:0.0` → exit 0，stdout 只有分隔符、pane_pid 为空串
 *   请求 `claude:99.0`（window 索引不存在）→ exit 0，解析到 `claude:2.3`
 *   请求 `claude:1.99`（pane 索引不存在）→ exit 0，解析到 `claude:1.1`
 *   请求 `clau:1.3`（会话名前缀）→ exit 0，解析到 `claude:1.3`
 * 所以既不能靠 exit code 判死活，也不能相信「拿到一个正数 pid」就等于命中了
 * 请求的那个 pane。这里让同一条 display 连 canonical 地址一起回显，再要求它与
 * 请求的 target **严格相等**：一次同时挡掉「空 pid」和「静默命中别的 pane」。
 * 格式串与 `discoverAdoptableSessions` 的 list-panes 完全一致，两边可直接比较。
 */
export function discoverAdoptableSessionByTarget(
  tmuxTarget: string,
  filterCliId?: CliId,
  filterExecutable?: string,
): AdoptableSession | undefined {
  let canonicalTarget: string;
  let panePid: number;
  try {
    const out = execSync(
      `tmux display -t ${shellescape(tmuxTarget)} -p '#{session_name}:#{window_index}.#{pane_index} #{pane_pid}'`,
      { encoding: 'utf-8', stdio: ['pipe', 'pipe', 'pipe'], env: tmuxEnv() },
    ).trim();
    // 必须按**最后**一个空格切：会话名本身可能含空格（如「AD 智投星:0.0 651511」）。
    // 与 discoverAdoptableSessions 解析 list-panes 的规则一致。
    const spaceIdx = out.lastIndexOf(' ');
    if (spaceIdx === -1) return undefined;
    canonicalTarget = out.slice(0, spaceIdx);
    panePid = Number(out.slice(spaceIdx + 1));
  } catch {
    // pane 已经不在了（或 tmux server 没起来）——交给调用方回落全量扫描。
    return undefined;
  }
  // tmux 解析到了别的 pane（前缀命中 / 索引不存在时回落到活动 pane）→ 当作没找到。
  if (canonicalTarget !== tmuxTarget) return undefined;
  // 死目标下 pane_pid 是空串，`Number('') === 0` 且 `isNaN(0) === false`——必须显式
  // 挡掉 0 与负数，否则 findCliProcess(0, ...) 会从 pid 0 开始遍历整棵进程树，
  // 每个节点再 fork 一次全量 `ps`，实测 >45s 同步冻结（比它要优化掉的 5.4s 更糟，
  // 且直接冻住 daemon 事件循环、波及所有 bot）。
  if (!Number.isInteger(panePid) || panePid <= 0) return undefined;
  return resolveAdoptableSessionForPane(tmuxTarget, panePid, filterCliId, filterExecutable);
}

/**
 * Scan all tmux panes for running CLI processes that can be adopted by Botmux.
 *
 * Skips `bmx-*` prefixed sessions (already managed by Botmux).
 * For each remaining pane, recursively searches the process tree (up to 3 levels)
 * for known CLI binaries.
 *
 * @param filterCliId - If provided, only return sessions matching this CLI type.
 * @param filterExecutable - For a custom Codex runtime, require this executable's basename exactly.
 */
export function discoverAdoptableSessions(filterCliId?: CliId, filterExecutable?: string): AdoptableSession[] {
  const results: AdoptableSession[] = [];

  // 1. List all tmux panes
  let panesRaw: string | undefined;
  try {
    panesRaw = execSync(
      "tmux list-panes -a -F '#{session_name}:#{window_index}.#{pane_index} #{pane_pid}'",
      { encoding: 'utf-8', stdio: ['pipe', 'pipe', 'pipe'], env: tmuxEnv() },
    );
  } catch {
    panesRaw = undefined;
  }

  if (panesRaw) {

    const lines = panesRaw.split('\n').filter(Boolean);

    for (const line of lines) {
      // Parse: "session_name:window_index.pane_index pane_pid"。
      // 必须按最后一个空格切分：会话名本身可能含空格（如「AD 智投星:0.0 651511」），
      // 按第一个空格切会把 pid 解析成 NaN，pane 被静默跳过、/adopt 扫不到。
      const spaceIdx = line.lastIndexOf(' ');
      if (spaceIdx === -1) continue;

      const tmuxTarget = line.slice(0, spaceIdx);
      const panePid = Number(line.slice(spaceIdx + 1));
      if (isNaN(panePid)) continue;

      // 2-6 与单 pane 快路径共用同一份判定，见 resolveAdoptableSessionForPane。
      const session = resolveAdoptableSessionForPane(tmuxTarget, panePid, filterCliId, filterExecutable);
      if (session) results.push(session);
    }
  }

  results.push(...discoverHerdrAdoptableSessions(filterCliId, filterExecutable));
  return results;
}

/**
 * Re-check that a specific pane still has the expected CLI process running.
 * Used to validate an adopt target right before the actual adoption.
 *
 * `filterCliId` MUST mirror the filter discovery used. A Cursor agent installed
 * under the generic name `agent` is only recognized as a CLI when filtered to
 * 'cursor' (see cliIdForComm); without the same filter here, discovery surfaces
 * the session but validation re-identifies nothing and wrongly reports it exited.
 */
export function validateTmuxAdoptTarget(
  tmuxTarget: string,
  expectedPid: number,
  filterCliId?: CliId,
  filterExecutable?: string,
): boolean {
  // Verify the tmux pane still exists and get its shell PID
  let panePid: number;
  try {
    const out = execSync(
      `tmux display -t ${shellescape(tmuxTarget)} -p '#{pane_pid}'`,
      { encoding: 'utf-8', stdio: ['pipe', 'pipe', 'pipe'], env: tmuxEnv() },
    ).trim();
    panePid = Number(out);
    // 死/歧义目标下 `tmux display` 打印空 stdout 并以 exit 0 返回（不进 catch），
    // 于是 `Number('') === 0` 且 `isNaN(0) === false`——必须显式挡掉 0 与负数，否则
    // hasCliProcess(0, expectedPid, 6) 会从 pid 0 开始 BFS 整棵进程树、每个节点再
    // fork 一次全量 `ps`（实测 >20s 同步冻结），并且一旦 expectedPid 恰好还活在机器
    // 上任意位置就误报 alive。这条路径由 daemon 重启时对持久化 adopt 目标的校验触发
    // （session-manager.ts 的 restore），目标 pane 可能已在两次重启间消失。
    // 与 discoverAdoptableSessionByTarget 的守卫同源。
    if (!Number.isInteger(panePid) || panePid <= 0) return false;
  } catch {
    return false;
  }

  // Search for the expected PID itself. A Codex Node launcher can match by
  // argv before the native Codex child, so validating only the first generic
  // match would reject the native pid returned by discovery.
  return hasCliProcess(panePid, expectedPid, 6, filterCliId, filterExecutable);
}


export type AdoptValidationResult = 'alive' | 'missing' | 'unknown';

export function validateHerdrAdoptTarget(
  sessionName: string | undefined,
  paneId: string | undefined,
  expectedPid?: number,
  expectedCliId?: CliId,
  filterExecutable?: string,
): AdoptValidationResult {
  if (!sessionName || !paneId) return 'missing';
  const rawAgents = tryHerdrJson(['--session', sessionName, 'agent', 'list']);
  if (!rawAgents.ok) return 'unknown';
  const listed = extractHerdrAgents(rawAgents.value).some((agent: any) => agent?.pane_id === paneId);
  // A matching pane id proves only that the pane still exists. Herdr can reuse
  // that pane for another process after the originally discovered CLI exits,
  // so PID/CLI-constrained adoption must re-check the foreground process too.
  if (listed && !expectedPid && !expectedCliId) return 'alive';

  // Validate constrained listed panes, plus hook-less/unknown panes (notably
  // TraeX before its first lifecycle hook), against the live foreground process.
  const rawInfo = tryHerdrJson(['--session', sessionName, 'pane', 'process-info', '--pane', paneId]);
  if (!rawInfo.ok) return 'unknown';
  const process = herdrPaneCliProcess(rawInfo.value, expectedCliId, expectedPid, filterExecutable);
  if (!process) return 'missing';
  if (expectedPid && process.pid !== expectedPid) return 'missing';
  return 'alive';
}

export function validateAdoptTarget(
  target: AdoptableSession | OrcaAdoptableSession | NonNullable<import('./types.js').DaemonSession['adoptedFrom']>,
  filterExecutable?: string,
): boolean {
  return validateAdoptTargetState(target, filterExecutable) === 'alive';
}

export function validateAdoptTargetState(
  target: AdoptableSession | OrcaAdoptableSession | NonNullable<import('./types.js').DaemonSession['adoptedFrom']>,
  filterExecutable?: string,
): AdoptValidationResult {
  if (target.source === 'orca') {
    // Orca reports only an agent kind, so it cannot prove that a terminal is
    // running the configured custom distribution. Keep restore as strict as
    // initial discovery instead of silently widening the match after restart.
    if (filterExecutable) return 'missing';
    if (!target.orcaTerminalHandle || !target.orcaWorktreeId || !target.orcaAgentIdentity) return 'missing';
    return validateOrcaAdoptTarget({
      orcaTerminalHandle: target.orcaTerminalHandle,
      orcaPtyId: target.orcaPtyId,
      orcaIncarnationId: target.orcaIncarnationId,
      orcaExecutionHostId: target.orcaExecutionHostId,
      orcaWorktreeId: target.orcaWorktreeId,
      orcaAgentIdentity: target.orcaAgentIdentity,
      orcaInstance: target.orcaInstance ?? 'relay',
    });
  }
  if (target.source === 'herdr') {
    const pid = 'originalCliPid' in target
      ? target.originalCliPid
      : ('cliPid' in target ? target.cliPid : undefined);
    return validateHerdrAdoptTarget(
      target.herdrSessionName,
      target.herdrPaneId ?? target.herdrTarget,
      pid,
      target.cliId,
      filterExecutable,
    );
  }
  const pid = 'originalCliPid' in target
    ? target.originalCliPid
    : ('cliPid' in target ? target.cliPid : undefined);
  if (!target.tmuxTarget || !pid) return 'missing';
  return validateTmuxAdoptTarget(target.tmuxTarget, pid, target.cliId, filterExecutable) ? 'alive' : 'missing';
}

// 仅供单测使用 —— 暴露内部 helper，方便覆盖跨平台 (Linux /proc vs macOS ps/lsof/pgrep)
// 的回归路径。生产代码不要直接消费这些导出。
export const __testOnly_readComm = readComm;
export const __testOnly_readCwd = readCwd;
export const __testOnly_getChildPids = getChildPids;

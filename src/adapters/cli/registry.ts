import { spawn, spawnSync } from 'node:child_process';
import { existsSync, realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { isAbsolute, join, resolve } from 'node:path';
import { locateExecutable } from '../../utils/executable.js';
import type { CliAdapter, CliId, StructuredBridgeSpec } from './types.js';
import { cliSupportsConfigDir } from '../../core/cli-config-dir.js';
export { cliSupportsConfigDir };
import { createClaudeCodeAdapter } from './claude-code.js';
import { createSeedAdapter } from './seed.js';
import { createRelayAdapter } from './relay.js';
import { createAidenAdapter } from './aiden.js';
import { createCocoAdapter, cocoBridgeSpec } from './coco.js';
import { createCodexAdapter, codexBridgeSpec } from './codex.js';
import { createCodexAppAdapter } from './codex-app.js';
import { createCursorAdapter, cursorBridgeSpec } from './cursor.js';
import { createGeniusAdapter } from './genius.js';
import { createOpenCodeAdapter } from './opencode.js';
import { createOpenCode2Adapter } from './opencode2.js';
import { createMiMoCodeAdapter } from './mimocode.js';
import { createAntigravityAdapter, antigravityBridgeSpec } from './antigravity.js';
import { createAntigravityAcpAdapter } from './antigravity-acp.js';
import { antigravityTransport } from '../../services/antigravity-transport.js';
import { createMtrAdapter } from './mtr.js';
import { createHermesAdapter } from './hermes.js';
import { createMiraAdapter } from './mira.js';
import { createMirAdapter } from './mir.js';
import { createTraexAdapter, traexBridgeSpec } from './traex.js';
import { createPiAdapter, piBridgeSpec } from './pi.js';
import { createCopilotAdapter } from './copilot.js';
import { createOhMyPiAdapter, ompBridgeSpec } from './oh-my-pi.js';
import { createEbsdAdapter, ebsdBridgeSpec } from './ebsd.js';
import { createKimiAdapter } from './kimi.js';
import { createCodemAdapter, defaultCodemExecutable } from './codem.js';
import { createGrokAdapter, grokBridgeSpec } from './grok.js';
import { createKiroCliAdapter } from './kiro-cli.js';
import { createRiffAdapter } from './riff.js';
import { createReasonixAdapter } from './reasonix.js';
import { createDshAdapter } from './dsh.js';
import { createDshWebAdapter } from './dsh-web.js';
import { createDshTuiAdapter } from './dsh-tui.js';
import { createMojoAdapter } from './mojo.js';
import { createMinimaxAdapter } from './minimax.js';
import { createRemoteRunnerAdapter } from './remote-runner.js';
import { createZcodeAdapter } from './zcode.js';
import { createDoubaoAdapter, doubaoBridgeSpec } from './doubao.js';
import { createDoubaoAcpAdapter } from './doubao-acp.js';
import { doubaoTransport } from '../../services/doubao-transport.js';
import { codebuddyBridgeSpec, createCodebuddyAdapter } from './codebuddy.js';
import { createNcaAdapter, ncaBridgeSpec } from './nca.js';
import { createAtomcodeAdapter } from './atomcode.js';
import { createQodercliAdapter } from './qodercli.js';
import { createOnlyLoopsAdapter } from './onlyloops.js';
import { createLinboAdapter } from './linbo.js';
import { retiredCli, retiredCliNotice } from './retired-cli.js';

/**
 * The first CLI executable (or nested runner dependency) before shell
 * resolution.  Keep this next to the adapter factory switch so adding an
 * adapter cannot accidentally make cheap setup/dashboard availability checks
 * instantiate the adapter and trigger its lazy `resolvedBin` shell probes.
 */
const RAW_CLI_EXECUTABLES: Readonly<Record<CliId, string | undefined>> = {
  'claude-code': 'claude',
  seed: 'seed',
  relay: 'relay',
  aiden: 'aiden',
  coco: 'coco',
  codex: 'codex',
  // The adapter itself launches a bundled Node runner; codex is its real
  // second-stage dependency.
  'codex-app': 'codex',
  cursor: 'cursor-agent',
  genius: 'genius',
  opencode: 'opencode',
  opencode2: 'opencode2',
  mimocode: 'mimo',
  antigravity: 'agy',
  mtr: 'mtr',
  hermes: 'hermes',
  // API-backed; no local executable is required.
  mira: undefined,
  // The adapter itself launches a bundled Node runner; mircli is its real
  // second-stage dependency.
  mir: 'mircli',
  traex: 'traex',
  pi: 'pi',
  copilot: 'copilot',
  'oh-my-pi': 'omp',
  ebsd: 'ebsd',
  kimi: 'kimi',
  grok: 'grok',
  'kiro-cli': 'kiro-cli',
  // API-backed; no local executable is required.
  riff: undefined,
  reasonix: 'reasonix',
  // The adapter itself launches a bundled Node runner; `dsh` (the CLI) is
  // its real second-stage dependency.
  dsh: 'dsh',
  'dsh-web': undefined,
  // PTY-driven TUI variant of dsh. Selected via the bot's dshRuntime='tui'
  // toggle, not directly from the CLI dropdown (absent from CLI_ID_CHOICES).
  'dsh-tui': 'dsh-tui',
  // The worker never spawns this (MojoBackend shells out per turn), but the
  // binary DOES have to exist locally — unlike riff/mira, which are pure HTTP.
  // Declaring it lets `botmux setup` fail fast on a missing install instead of
  // letting the first IM message die with ENOENT.
  mojo: 'mojo',
  // MiniMax Code — native exec stream-json, wrapped by minimax-runner.
  minimax: 'mcode',
  'remote-runner': 'botmux-remote-runner',
  codem: 'codem',
  zcode: 'zcode',
  // npm launcher (`scripts/run.cjs`) that execs the native runtime.
  doubao: 'doubao',
  nca: 'nca',
  // AtomCode — native ACP over stdio, wrapped by atomcode-runner.
  atomcode: 'atomcode',
  // npm `@tencent-ai/codebuddy-code`; `cbc` is the same binary's short name.
  codebuddy: 'codebuddy',
  // Qoder CLI — native ACP over stdio, wrapped by qoder-runner.
  qodercli: 'qodercli',
  // OnlyLoops — generic ACP v1 stdio server (`onlyloops acp`), wrapped by onlyloops-runner.
  onlyloops: 'onlyloops',
  // Linbo CLI — NDJSON print mode (`linbo -p - --json`), wrapped by linbo-runner.
  linbo: 'linbo',
};

/**
 * Every known CLI id, derived from the closed `Record<CliId, …>` above rather
 * than re-typed by hand.
 *
 * A hand-maintained duplicate of this list in dashboard.ts silently went stale
 * twice (it was missing both `reasonix` and `mojo`), because a plain
 * `CliId[]` literal is only checked for *bad* members — never for missing ones.
 * Deriving it means adding a CLI to RAW_CLI_EXECUTABLES (which tsc forces) is
 * enough, and no consumer can drift again.
 */
export const ALL_CLI_IDS: readonly CliId[] = Object.keys(RAW_CLI_EXECUTABLES) as CliId[];

/** Return the unresolved command without constructing an adapter or spawning a
 * shell.  This is deliberately safe for synchronous UI option enumeration. */
export function rawCliExecutable(id: CliId, pathOverride?: string): string | undefined {
  const normalized = id.toLowerCase() as CliId;
  const override = pathOverride?.trim();
  return override || (normalized === 'codem' ? defaultCodemExecutable() : RAW_CLI_EXECUTABLES[normalized]);
}

/**
 * Short names `/cli` accepts besides the cliId, so a CLI can be picked from a
 * phone without typing `claude-code` or `oh-my-pi`. The program name in
 * RAW_CLI_EXECUTABLES (`claude`, `omp`, `agy` …) is always accepted too and is
 * not repeated here. Keyed by the full CliId union: a new CLI does not compile
 * until its aliases are decided (an empty list is fine).
 *
 * A name may belong to several CLIs (`trae` is both TRAE CLI generations);
 * `/cli` then lists the candidates instead of picking one. An exact cliId always
 * wins, which is how `codex` — also codex-app's program — stays Codex.
 */
const CLI_SHORT_ALIASES: Readonly<Record<CliId, readonly string[]>> = {
  'claude-code': ['cc'],
  seed: [],
  relay: [],
  aiden: [],
  coco: ['trae'],
  codex: [],
  'codex-app': [],
  cursor: [],
  genius: [],
  opencode: [],
  opencode2: [],
  mimocode: [],
  antigravity: [],
  mtr: [],
  hermes: [],
  mira: [],
  mir: [],
  traex: ['traecli', 'trae'],
  pi: [],
  copilot: [],
  'oh-my-pi': [],
  ebsd: [],
  kimi: [],
  grok: [],
  'kiro-cli': ['kiro'],
  riff: [],
  reasonix: [],
  dsh: [],
  'dsh-tui': [],
  'dsh-web': [],
  mojo: [],
  minimax: [],
  'remote-runner': [],
  codem: [],
  zcode: [],
  doubao: [],
  nca: [],
  atomcode: [],
  codebuddy: ['cbc'],
  qodercli: ['qoder'],
  onlyloops: [],
  linbo: ['lb'],
};

/** Every non-id name of each CLI: its program name, then its short aliases. */
export const CLI_ALIASES: Readonly<Record<CliId, readonly string[]>> = Object.fromEntries(
  ALL_CLI_IDS.map((id): [CliId, readonly string[]] => [id, [...new Set(
    [RAW_CLI_EXECUTABLES[id], ...CLI_SHORT_ALIASES[id]]
      .filter((name): name is string => !!name && name !== id),
  )]]),
) as Record<CliId, readonly string[]>;

export type CliNameResolution =
  | { readonly kind: 'cli'; readonly cliId: CliId }
  | { readonly kind: 'ambiguous'; readonly candidates: readonly CliId[] }
  | { readonly kind: 'unknown' };

/**
 * Resolve what a user typed to pick a CLI, case-insensitively: an exact cliId
 * first, then an alias that names exactly one CLI.
 */
export function resolveCliName(
  input: string,
  aliases: Readonly<Record<CliId, readonly string[]>> = CLI_ALIASES,
): CliNameResolution {
  const name = input.trim().toLowerCase();
  if (!name) return { kind: 'unknown' };
  const exact = ALL_CLI_IDS.find(id => id === name);
  if (exact) return { kind: 'cli', cliId: exact };
  const candidates = ALL_CLI_IDS.filter(id => aliases[id]?.includes(name));
  if (candidates.length === 1) return { kind: 'cli', cliId: candidates[0]! };
  if (candidates.length > 1) return { kind: 'ambiguous', candidates };
  return { kind: 'unknown' };
}

/** The aliases that select `id` on their own — shadowed or shared ones left out. */
export function cliAliasesSelecting(
  id: CliId,
  aliases: Readonly<Record<CliId, readonly string[]>> = CLI_ALIASES,
): string[] {
  return (aliases[id] ?? []).filter(name => {
    const resolved = resolveCliName(name, aliases);
    return resolved.kind === 'cli' && resolved.cliId === id;
  });
}

export const RESOLVE_COMMAND_SCRIPT = `
cmd="$1"
if [ -z "$PATH" ]; then exit 127; fi
end_marker="__botmux_path_end_$$__"
remaining="$PATH:/$end_marker"
while [ -n "$remaining" ]; do
  case "$remaining" in
    *:*) dir="\${remaining%%:*}"
         remaining="\${remaining#*:}" ;;
    *)   dir="$remaining"
         remaining="" ;;
  esac
  if [ "$dir" = "/$end_marker" ]; then exit 127; fi
  if [ -z "$dir" ]; then dir="."; fi
  candidate="$dir/$cmd"
  if [ -f "$candidate" ] && [ -x "$candidate" ]; then
    # Canonicalize the PATH directory in the probe shell. Lexically collapsing
    # dot-dot in the parent Node process can disagree with kernel resolution
    # when a preceding PATH component is a symlink. Keep the final entry name
    # (and its symlink chain) untouched; only the directory is made physical.
    # CDPATH can redirect cd and print the selected directory; the double-dash
    # keeps a PATH entry beginning with - from being parsed as an option.
    abs_dir=$(CDPATH= cd -P -- "$dir" 2>/dev/null && pwd -P)
    if [ -n "$abs_dir" ]; then
      printf '%s/%s\\n' "$abs_dir" "$cmd"
      exit 0
    fi
  fi
done
exit 127
`;

function commandProbeArgv(sh: string, flags: string, cmd: string, useSetsid = true): string[] {
  const args = [sh, flags, RESOLVE_COMMAND_SCRIPT, 'botmux-resolve-command', cmd];
  return useSetsid && existsSync('/usr/bin/setsid') ? ['/usr/bin/setsid', '-w', ...args] : args;
}

function commandProbePath(stdout: string): string | undefined {
  return stdout.split(/\r?\n/).map(line => line.trim()).filter(Boolean)
    .reverse().find(line => isAbsolute(line));
}

/** macOS desktop apps bundle a standalone Codex binary even when `codex` is
 * not installed on PATH. ChatGPT is the current app name; keep the legacy
 * Codex.app locations so existing installations continue to work. */
export function macOSBundledCodexCandidates(userHome = homedir()): string[] {
  return ['ChatGPT.app', 'Codex.app'].flatMap(appName => [
    join('/Applications', appName, 'Contents', 'Resources', 'codex'),
    join(userHome, 'Applications', appName, 'Contents', 'Resources', 'codex'),
  ]);
}

/** Absolute paths and relative launchers containing a path separator are already
 * direct executable references. `command -v` cannot turn them into an absolute
 * PATH result; probing them only repeats work and returns the original string. */
export function isExecutablePathReference(cmd: string): boolean {
  return isAbsolute(cmd) || cmd.includes('/') || cmd.includes('\\');
}

/** Resolve a command name to its absolute path via a login/interactive shell.
 *  Tries login shell first (-lc), then interactive shell (-ic) for tools
 *  whose installers add PATH entries to .bashrc/.zshrc only. The command is
 *  passed as positional argv ($1), never interpolated into the shell program:
 *  spaces and shell metacharacters therefore remain one literal filename. */
export function resolveCommand(cmd: string): string {
  if (isExecutablePathReference(cmd)) return cmd;
  const shell = process.env.SHELL || '/bin/zsh';
  const shells = [shell, '/bin/zsh', '/bin/bash'].filter((v, i, a) => a.indexOf(v) === i);
  // `setsid` (util-linux) runs the probe in its own session with NO controlling
  // terminal. Absent on macOS — there the tty-free stdio below is the safeguard.
  // -lc: login shell (sources .profile/.zprofile) — covers npm/nvm/fnm installs
  // -ic: interactive shell (sources .bashrc/.zshrc) — covers installers like opencode
  for (const flags of ['-lc', '-ic']) {
    for (const sh of shells) {
      // Harden the probe so it can't disturb the caller's terminal:
      //  - stdio ['ignore','pipe','ignore'] → stdin & stderr are /dev/null, so a
      //    `read` in the user's rc gets EOF instead of blocking, and the
      //    interactive `-ic` shell sees no tty on its fds → it won't enable job
      //    control or tcsetpgrp the controlling terminal;
      //  - `setsid` (when present) gives it its own session with no controlling
      //    tty, so even rc that pokes /dev/tty directly can't grab it or
      //    SIGTTIN-suspend us.
      // Without this, probing a CLI during `botmux setup` could silently
      // suspend setup (the reported "[1]+ Stopped" with no error). `-ic` is
      // kept so rc-only installs are still found.
      const argv = commandProbeArgv(sh, flags, cmd);
      const result = spawnSync(argv[0]!, argv.slice(1), {
        encoding: 'utf-8',
        timeout: 5_000,
        stdio: ['ignore', 'pipe', 'ignore'],
      });
      // Rc files may echo banners to stdout before the resolver output, so take
      // the LAST path-like line — and only after a clean exit, so a failed
      // lookup can't let an echoed path-looking line masquerade as a result.
      if (result.status !== 0) continue;
      const found = commandProbePath(result.stdout ?? '');
      if (found) return found;
    }
  }
  if (process.platform === 'darwin' && cmd === 'codex') {
    for (const candidate of macOSBundledCodexCandidates()) {
      if (existsSync(candidate)) return candidate;
    }
  }
  return cmd;
}

/**
 * Dashboard probes use the same shells, lookup program and desktop fallback
 * as the worker, without blocking the HTTP event loop. A timeout or broken
 * shell is inconclusive, rather than evidence that a CLI is uninstalled.
 */
export async function resolveCommandAsync(
  cmd: string,
  opts: { env?: NodeJS.ProcessEnv; timeoutMs?: number } = {},
): Promise<{ resolved: string; inconclusive: boolean }> {
  if (isExecutablePathReference(cmd)) return { resolved: cmd, inconclusive: false };
  const env = opts.env ?? process.env;
  const shells = [env.SHELL || '/bin/zsh', '/bin/zsh', '/bin/bash']
    .filter((v, i, a) => a.indexOf(v) === i);
  let inconclusive = false;
  for (const flags of ['-lc', '-ic']) {
    for (const sh of shells) {
      // detached spawn already creates a new session on POSIX. Wrapping it
      // in setsid again would fork out of the process group we reap below.
      const argv = commandProbeArgv(sh, flags, cmd, false);
      const result = await new Promise<{ stdout: string; status: number | null; failed: boolean }>(resolve => {
        const child = spawn(argv[0]!, argv.slice(1), {
          env, detached: true, stdio: ['ignore', 'pipe', 'ignore'],
        });
        let stdout = '';
        let settled = false;
        const finish = (status: number | null, failed: boolean) => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          // Rc files can leave background children holding stdout open. Do not
          // wait for their pipe EOF, and reap the isolated probe process group.
          try { if (child.pid) process.kill(-child.pid, 'SIGKILL'); } catch { child.kill('SIGKILL'); }
          child.stdout?.destroy();
          resolve({ stdout, status, failed });
        };
        const timer = setTimeout(() => finish(null, true), opts.timeoutMs ?? 5_000);
        child.stdout?.setEncoding('utf8');
        child.stdout?.on('data', (chunk: string) => {
          stdout += chunk;
          if (stdout.length > 64 * 1024) finish(null, true);
        });
        child.once('error', (err: NodeJS.ErrnoException) => finish(null, err.code !== 'ENOENT'));
        child.once('close', status => finish(status, status === null || (status !== 0 && status !== 1 && status !== 127)));
      });
      inconclusive ||= result.failed;
      if (result.status !== 0) continue;
      const found = commandProbePath(result.stdout);
      if (found) return { resolved: found, inconclusive: false };
    }
  }
  if (process.platform === 'darwin' && cmd === 'codex') {
    for (const candidate of macOSBundledCodexCandidates(env.HOME)) {
      if (existsSync(candidate)) return { resolved: candidate, inconclusive: false };
    }
  }
  return { resolved: cmd, inconclusive };
}

/** Canonical filesystem identity for install inspection and security checks.
 * Do not use as a spawn target: dispatchers can depend on the entry name or
 * directory. Launch via resolveCommandEntry; sandboxes must expose its links. */
export function resolveCommandReal(cmd: string): string {
  const resolved = resolveCommand(cmd);
  if (!isExecutablePathReference(resolved)) return resolved;
  try { return realpathSync(resolved); } catch { return resolved; }
}

/** Executable entry for spawning/probing, retaining symlinks and argv[0]. */
export function resolveCommandEntry(cmd: string): string {
  const entry = resolveCommand(cmd);
  return isExecutablePathReference(entry) ? resolve(entry) : entry;
}

/**
 * Locate an executable the way `execvp` will at spawn time: an absolute path is
 * checked directly, a bare name is searched across the current process's PATH.
 * Returns the resolved absolute path, or null when nothing runnable is found.
 *
 * Used by the worker as a pre-flight before spawning the CLI, so a missing
 * binary becomes one clear, reproducible message to the user instead of a
 * silent crash-loop. Cheap and shell-free (no rc side effects).
 */
export function locateOnPath(cmd: string): string | null {
  return locateExecutable(cmd);
}

/** Per-bot launch options that change WHERE an adapter's CLI keeps its data. */
export interface CliAdapterOptions {
  /** Opt-in ACP transport; absent retains the native Antigravity terminal. */
  readonly antigravityTransport?: 'terminal' | 'acp';
  /** Opt-in ACP transport; absent retains the native Doubao terminal. */
  readonly doubaoTransport?: 'terminal' | 'acp';
  /**
   * Claude Code 通过 CLAUDE_CONFIG_DIR 指定数据根，hook、.claude.json 和旧网关清理都跟随该目录。
   * Codex 通过 CODEX_HOME 统一配置、历史、skills、transcript 和 worker 的数据根。
   * 不支持配置目录的 CLI 忽略此项，见 cliSupportsConfigDir。
   */
  readonly configDir?: string;
}

export { createClaudeCodeAdapter, createSeedAdapter, createRelayAdapter, createAidenAdapter, createCocoAdapter, createCodexAdapter, createCodexAppAdapter, createCursorAdapter, createGeniusAdapter, createOpenCodeAdapter, createOpenCode2Adapter, createMiMoCodeAdapter, createAntigravityAdapter, createMtrAdapter, createHermesAdapter, createMiraAdapter, createMirAdapter, createTraexAdapter, createPiAdapter, createCopilotAdapter, createOhMyPiAdapter, createEbsdAdapter, createKimiAdapter, createCodemAdapter, createGrokAdapter, createKiroCliAdapter, createRiffAdapter, createReasonixAdapter, createDshAdapter, createDshWebAdapter, createDshTuiAdapter, createMojoAdapter, createMinimaxAdapter, createRemoteRunnerAdapter, createZcodeAdapter, createDoubaoAdapter, createDoubaoAcpAdapter, createNcaAdapter, createAtomcodeAdapter, createCodebuddyAdapter, createQodercliAdapter, createLinboAdapter };

/** The CLI id a session actually runs with.
 *
 * A bot keeps `cliId='dsh'` and selects the PTY-driven TUI through its
 * `dshRuntime` toggle, so the worker (and every display/copy surface that asks
 * "will a resume restore history?") must map that pair to the `dsh-tui`
 * adapter. Keeping the mapping here — rather than re-deriving it per caller —
 * is what stops the worker from resuming through one adapter while the closed
 * card / resume receipt describe another. */
export function resolveEffectiveCliId(
  cliId: string,
  dshRuntime?: 'official' | 'tui',
): CliId {
  return (cliId === 'dsh' && dshRuntime === 'tui' ? 'dsh-tui' : cliId) as CliId;
}

/**
 * Whether a CLI's native conversation id is an exact target that must survive
 * the tier-2 repeated-restart fresh-demotion path. DSH SDK and DSH Web both
 * address one stable server/SDK session (`session-<botmux id>` or the resumed
 * native id); dropping `--resume` would silently create a different Host
 * conversation. The PTY `dsh-tui` variant is intentionally excluded.
 */
export function cliKeepsExactResumeAcrossRestarts(cliId: string | undefined): boolean {
  return cliId === 'dsh' || cliId === 'dsh-web';
}

const nativeSessionWebAdapters = new Map<string, () => CliAdapter>([['dsh-web', createDshWebAdapter]]);

export function hasNativeSessionWeb(cliId: string | undefined): boolean {
  return !!cliId && nativeSessionWebAdapters.has(cliId.toLowerCase());
}

export function nativeSessionWebAdapter(cliId: string | undefined): CliAdapter | undefined {
  return cliId ? nativeSessionWebAdapters.get(cliId.toLowerCase())?.() : undefined;
}

/**
 * Whether the session runs a dsh runner that auto-captures the turn's final
 * text and delivers it to the chat itself (its first-turn `<botmux_identity>`
 * forbids `botmux send`), so prompt envelopes must not demand the explicit
 * `botmux send --response-kind final` reminder — the same runner-auto-delivery
 * caliber as codex-app.
 *
 * `dsh-web` (the official Web API Gateway runner) is always runner-auto and is
 * unaffected by the legacy `dshRuntime: 'tui'` toggle. For bare `dsh`, the
 * PTY-driven `dsh-tui` variant (`dshRuntime: 'tui'`, effective id `dsh-tui`) is
 * an ordinary send-mode PTY CLI and must keep the standard reminder; an
 * undefined/unknown runtime is the official default. Passing the already-resolved
 * `dsh-tui` id also returns false.
 */
export function isDshOfficialRunnerCliId(
  cliId: string | null | undefined,
  dshRuntime?: 'official' | 'tui',
): boolean {
  // dsh-web always runs the auto-delivering Web Gateway runner; the legacy
  // dshRuntime tui toggle applies only to bare `dsh`.
  if (cliId === 'dsh-web') return true;
  return cliId === 'dsh' && dshRuntime !== 'tui';
}

/** Synchronous version for use in worker process. */
export function createCliAdapterSync(id: CliId, pathOverride?: string, opts?: CliAdapterOptions): CliAdapter {
  switch (id.toLowerCase() as CliId) {
    case 'claude-code': return createClaudeCodeAdapter(pathOverride, opts?.configDir || undefined);
    case 'seed': return createSeedAdapter(pathOverride);
    case 'relay': return createRelayAdapter(pathOverride);
    case 'aiden': return createAidenAdapter(pathOverride);
    case 'coco': return createCocoAdapter(pathOverride);
    case 'codex': return createCodexAdapter(pathOverride, opts?.configDir || undefined);
    case 'codex-app': return createCodexAppAdapter(pathOverride);
    case 'cursor': return createCursorAdapter(pathOverride);
    case 'genius': return createGeniusAdapter(pathOverride);
    case 'opencode': return createOpenCodeAdapter(pathOverride);
    case 'opencode2': return createOpenCode2Adapter(pathOverride);
    case 'mimocode': return createMiMoCodeAdapter(pathOverride);
    case 'antigravity': return opts?.antigravityTransport === 'acp'
      ? createAntigravityAcpAdapter(pathOverride) : createAntigravityAdapter(pathOverride);
    case 'mtr': return createMtrAdapter(pathOverride);
    case 'hermes': return createHermesAdapter(pathOverride);
    case 'mira': return createMiraAdapter(pathOverride);
    case 'mir': return createMirAdapter(pathOverride);
    case 'traex': return createTraexAdapter(pathOverride);
    case 'pi': return createPiAdapter(pathOverride);
    case 'copilot': return createCopilotAdapter(pathOverride);
    case 'oh-my-pi': return createOhMyPiAdapter(pathOverride);
    case 'ebsd': return createEbsdAdapter(pathOverride);
    case 'kimi': return createKimiAdapter(pathOverride);
    case 'codem': return createCodemAdapter(pathOverride);
    case 'grok': return createGrokAdapter(pathOverride);
    case 'kiro-cli': return createKiroCliAdapter(pathOverride);
    case 'riff': return createRiffAdapter(pathOverride);
    case 'reasonix': return createReasonixAdapter(pathOverride);
    case 'dsh': return createDshAdapter(pathOverride);
    case 'dsh-web': return createDshWebAdapter();
    case 'dsh-tui': return createDshTuiAdapter(pathOverride);
    case 'mojo': return createMojoAdapter(pathOverride);
    case 'minimax': return createMinimaxAdapter(pathOverride);
    case 'remote-runner': return createRemoteRunnerAdapter(pathOverride);
    case 'zcode': return createZcodeAdapter(pathOverride);
    case 'doubao': return opts?.doubaoTransport === 'acp'
      ? createDoubaoAcpAdapter(pathOverride) : createDoubaoAdapter(pathOverride);
    case 'nca': return createNcaAdapter(pathOverride);
    case 'atomcode': return createAtomcodeAdapter(pathOverride);
    case 'codebuddy': return createCodebuddyAdapter(pathOverride);
    case 'qodercli': return createQodercliAdapter(pathOverride);
    case 'onlyloops': return createOnlyLoopsAdapter(pathOverride);
    case 'linbo': return createLinboAdapter(pathOverride);
    default:
      // A session persisted on a removed CLI (e.g. switched with `/cli gemini`)
      // fails with the migration notice, not a bare "unknown adapter".
      if (retiredCli(id)) throw new Error(retiredCliNotice(id));
      throw new Error(`Unknown CLI adapter: ${id}`);
  }
}

/** Whether a CLI adapter exposes a reliable turn-terminal contract under the
 *  effective launch environment (for example, Antigravity only provides one
 *  when `AGY_BOTMUX_TRANSPORT=acp`). Fails closed on unknown CLIs or invalid
 *  transport values. */
export function cliAdapterHasReliableTurnTerminal(
  cliId: string | undefined,
  cliPathOverride?: string,
  env?: Readonly<Record<string, string>>,
): boolean {
  if (!cliId) return false;
  try {
    const normalized = cliId.toLowerCase() as CliId;
    const agyTransport = normalized === 'antigravity' ? antigravityTransport(env) : undefined;
    const dbTransport = normalized === 'doubao' ? doubaoTransport(env) : undefined;
    return createCliAdapterSync(
      normalized,
      cliPathOverride,
      agyTransport || dbTransport ? { antigravityTransport: agyTransport, doubaoTransport: dbTransport } : undefined,
    ).reliableTurnTerminal === true;
  } catch {
    return false;
  }
}

/**
 * Structured-transcript bridge capability of a CLI, WITHOUT constructing its
 * adapter. Some factories do real work up front (`createPiAdapter` /
 * `createOhMyPiAdapter` shell out through `resolveCommand`), and the worker asks
 * on every bridge tick, so this is a plain static lookup — the same specs that
 * each adapter exposes as `CliAdapter.bridgeSpec`
 * (`test/structured-bridge-spec.test.ts` pins the two together).
 *
 * hermes / mtr deliberately have none: their transcript is a SQLite store with
 * dedicated attach and ingest paths in the worker.
 */
export function bridgeSpecFor(cliId: string | undefined): StructuredBridgeSpec | undefined {
  switch (cliId) {
    case 'codex': return codexBridgeSpec;
    case 'traex': return traexBridgeSpec;
    case 'coco': return cocoBridgeSpec;
    case 'cursor': return cursorBridgeSpec;
    case 'antigravity': return antigravityBridgeSpec;
    case 'pi': return piBridgeSpec;
    case 'oh-my-pi': return ompBridgeSpec;
    case 'ebsd': return ebsdBridgeSpec;
    case 'grok': return grokBridgeSpec;
    case 'doubao': return doubaoBridgeSpec;
    case 'nca': return ncaBridgeSpec;
    case 'codebuddy': return codebuddyBridgeSpec;
    default: return undefined;
  }
}

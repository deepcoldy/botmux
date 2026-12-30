import { spawn, spawnSync } from 'node:child_process';
import { homedir } from 'node:os';
import { config } from '../config.js';
import { atomcodeLocalResumeHomeForSession } from '../services/atomcode-launch-home.js';
import { qoderLocalResumeConfigDirForSession } from '../services/qoder-launch-home.js';
import { delimiter } from 'node:path';
import type { DaemonSession } from './types.js';
import { resolveSessionLaunchModel } from './session-model.js';
import { getBot } from '../bot-registry.js';
import { createCliAdapterSync } from '../adapters/cli/registry.js';
import { withResumeCommandEnv } from '../adapters/cli/resume-command-env.js';
import { resolveSessionCliConfigDir } from './cli-config-dir.js';
import type { CliId } from '../adapters/cli/types.js';
import { buildWrappedLaunch, decorateResumeForWrapper, parseWrapperCli } from '../setup/cli-selection.js';
import { buildForgeTraexLaunch, decorateResumeForCliLaunchMode, type CliLaunchMode } from './cli-launch-mode.js';
import { stripPm2GracefulExitMarker } from '../pm2-graceful-exit.js';
import { probeTtadkDefaultModelFlag } from '../services/ttadk-model-catalog.js';
import { botInjectedEnv, buildSessionChildEnv, type EnvPolicy } from './env-policy.js';

type LocalTerminalBackend = 'cli' | 'app';

export type LocalTerminalOpenError =
  | 'cli_unavailable'
  | 'resume_unavailable'
  | 'unsupported_platform'
  | 'launcher_unavailable'
  | 'spawn_failed'
  | 'adapter_error';

export type LocalTerminalOpenResult =
  | { ok: true; backend: LocalTerminalBackend; command: string; launcher: string }
  | { ok: false; error: LocalTerminalOpenError; cliId?: string; executable?: string; detail?: string; command?: string };

type LocalCliCommandResult =
  | { ok: true; command: string; executable: string; mode: 'resume' | 'launch' }
  | { ok: false; error: 'cli_unavailable' | 'resume_unavailable' | 'adapter_error'; cliId?: string; executable?: string; detail?: string };

interface EffectiveCliConfig {
  cliId: CliId;
  cliPathOverride?: string;
  cliConfigDir?: string;
  wrapperCli?: string;
  cliLaunchMode?: CliLaunchMode;
  model?: string;
  readIsolation?: boolean;
  /** Live bot config readIsolation, before initConfig folding. */
  botReadIsolation?: boolean;
  env?: Record<string, string>;
  envUnset?: readonly string[];
  envPolicy?: EnvPolicy;
}

function shellQuote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

function onPath(bin: string): boolean {
  if (bin.includes('/')) return spawnSync('test', ['-x', bin]).status === 0;
  const paths = (process.env.PATH || '').split(delimiter).filter(Boolean);
  if (paths.some(dir => spawnSync('test', ['-x', `${dir}/${bin}`]).status === 0)) return true;
  const shell = process.env.SHELL || '/bin/zsh';
  const result = spawnSync(shell, ['-lc', `command -v ${shellQuote(bin)}`], {
    encoding: 'utf8',
    timeout: 3000,
    stdio: ['ignore', 'pipe', 'ignore'],
  });
  return result.status === 0 && (result.stdout ?? '').trim().length > 0;
}

function effectiveCliConfig(ds: DaemonSession): EffectiveCliConfig {
  let botCfg: { cliId?: CliId; cliPathOverride?: string; cliConfigDir?: string; wrapperCli?: string; cliLaunchMode?: CliLaunchMode; model?: string; readIsolation?: boolean; env?: Record<string, string>; envUnset?: readonly string[]; envPolicy?: EnvPolicy } | undefined;
  try { botCfg = getBot(ds.larkAppId).config; } catch { /* tests / deregistered bot */ }
  const skipBotSet = !!(ds.session.cliLaunchSnapshot || ds.session.cliInstanceBinding);
  const cliId = (ds.session.cliId ?? ds.initConfig?.cliId ?? botCfg?.cliId ?? 'claude-code') as CliId;
  return {
    cliId,
    cliPathOverride: ds.session.cliPathOverride ?? ds.initConfig?.cliPathOverride ?? botCfg?.cliPathOverride,
    // Frozen session dir wins; an unfrozen session that still inherits the Bot
    // launch shape picks up the live Bot cliConfigDir so a fresh local launch
    // (no native id yet) carries CODEX_HOME/CLAUDE_CONFIG_DIR too.
    cliConfigDir: resolveSessionCliConfigDir({
      cliId,
      agentFrozen: ds.session.agentFrozen,
      sessionCliConfigDir: ds.session.cliConfigDir,
      codexProfileHome: ds.session.codexProfileHome,
      botCliConfigDir: botCfg?.cliConfigDir,
      adoptedFrom: ds.session.adoptedFrom,
      cliLaunchSnapshot: ds.session.cliLaunchSnapshot,
      cliInstanceBinding: ds.session.cliInstanceBinding,
    }),
    wrapperCli: ds.session.wrapperCli ?? ds.initConfig?.wrapperCli ?? botCfg?.wrapperCli,
    cliLaunchMode: ds.session.cliLaunchMode ?? ds.initConfig?.cliLaunchMode ?? (ds.session.agentFrozen ? undefined : botCfg?.cliLaunchMode),
    // The model is not frozen onto the session: prefer what this session was
    // actually spawned with (initConfig), then what botmux would launch next
    // (live bot config — see resolveSessionLaunchModel).
    model: ds.initConfig?.model ?? resolveSessionLaunchModel(ds, botCfg),
    readIsolation: ds.initConfig?.readIsolation ?? botCfg?.readIsolation,
    // Raw live-bot fallback for the resume resolver; the resolver applies
    // initConfig.readIsolation explicit precedence itself.
    botReadIsolation: botCfg?.readIsolation,
    env: ds.initConfig?.env ?? (skipBotSet ? undefined : botCfg?.env),
    envUnset: ds.initConfig?.envUnset ?? botCfg?.envUnset,
    envPolicy: ds.initConfig?.envPolicy ?? botCfg?.envPolicy,
  };
}

function isCodexFamily(cliId: string): boolean {
  return cliId === 'codex' || cliId === 'codex-app';
}

function defaultLocalExecutable(cliId: CliId, adapterResolvedBin: string, cliPathOverride?: string): string | null {
  if (cliPathOverride?.trim()) return cliPathOverride.trim();
  if (cliId === 'codex-app') return 'codex';
  if (cliId === 'atomcode') return 'atomcode';
  if (cliId === 'qodercli') return 'qodercli';
  if (cliId === 'mira' || cliId === 'dsh') return null;
  if (cliId === 'mir') return 'mircli';
  if (cliId === 'linbo') return 'linbo';
  if (cliId === 'arkloop') return 'arkloop';
  return adapterResolvedBin;
}

function replaceFirstToken(command: string, executable: string): string {
  const rest = command.trim().replace(/^\S+/, '').trimStart();
  return rest ? `${shellQuote(executable)} ${rest}` : shellQuote(executable);
}

function shellJoin(parts: ReadonlyArray<string>): string {
  return parts.map(shellQuote).join(' ');
}

function commandForForgeLaunch(args: ReadonlyArray<string>): { command: string; executable: string } {
  const launch = buildForgeTraexLaunch(args);
  return { command: shellJoin([launch.bin, ...launch.args]), executable: launch.bin };
}

function commandForWrapperLaunch(
  wrapperCli: string,
  args: ReadonlyArray<string>,
  model?: string,
  ttadkUseDefaultModelFlag = false,
): { command: string; executable: string } {
  const tokens = parseWrapperCli(wrapperCli);
  const launch = buildWrappedLaunch(wrapperCli, args, (bin) => bin, { ttadkModel: model, ttadkUseDefaultModelFlag });
  return {
    command: shellJoin([launch.bin, ...launch.args]),
    executable: tokens[0] ?? launch.bin,
  };
}

function appleScriptString(value: string): string {
  return JSON.stringify(value);
}

export function localCliCommandForSession(
  ds: DaemonSession,
  runtimeDecision: { ttadkUseDefaultModelFlag?: boolean } = {},
): LocalCliCommandResult {
  const cfg = effectiveCliConfig(ds);
  const cwd = ds.workingDir || ds.session.workingDir || ds.adoptedFrom?.cwd || homedir();
  const cd = `cd ${shellQuote(cwd)}`;
  let adapter: ReturnType<typeof createCliAdapterSync>;
  try {
    adapter = createCliAdapterSync(cfg.cliId, cfg.cliPathOverride, { configDir: cfg.cliConfigDir });
  } catch (err) {
    return { ok: false, error: 'adapter_error', cliId: cfg.cliId, detail: err instanceof Error ? err.message : String(err) };
  }

  let rawResume: string | null;
  let resumeEnv: Readonly<Record<string, string>> | undefined;
  let resumeEnvUnset: readonly string[] | undefined;
  try {
    rawResume = adapter.buildResumeCommand?.({
      sessionId: ds.session.sessionId,
      cliSessionId: ds.session.cliSessionId,
    }) ?? null;
    const localAtomcodeHome = cfg.cliId === 'atomcode'
      ? atomcodeLocalResumeHomeForSession({
          larkAppId: ds.larkAppId,
          session: ds.session,
          initConfig: ds.initConfig,
          cliId: cfg.cliId,
          botReadIsolation: cfg.botReadIsolation,
          botWrapperCli: cfg.wrapperCli,
          sessionDataDir: process.env.SESSION_DATA_DIR ?? config.session.dataDir,
          env: cfg.env,
          envUnset: cfg.envUnset,
          // Probes must use the same live cwd/id the `cd` + resume command use.
          cliSessionIdOverride: ds.session.cliSessionId,
          workingDirOverride: cwd,
        })
      : undefined;
    // Qoder's isolated root is deterministic from the same launch facts as
    // AtomCode; without this the local resume command unsets QODER_CONFIG_DIR
    // and looks the native id up in the host default library. Legacy sessions
    // are the exception: if only the host target exists, resume from that host.
    const localQoderHome = cfg.cliId === 'qodercli'
      ? qoderLocalResumeConfigDirForSession({
          larkAppId: ds.larkAppId,
          session: ds.session,
          initConfig: ds.initConfig,
          cliId: cfg.cliId,
          botReadIsolation: cfg.botReadIsolation,
          botWrapperCli: cfg.wrapperCli,
          sessionDataDir: process.env.SESSION_DATA_DIR ?? config.session.dataDir,
          env: cfg.env,
          envUnset: cfg.envUnset,
          // Probes must use the same live cwd/id the `cd` + resume command use.
          cliSessionIdOverride: ds.session.cliSessionId,
          workingDirOverride: cwd,
        })
      : undefined;
    // A redirected session with an unsafe path chain or no valid target must
    // not print an exact-resume command or leak a host/outside root. Let the
    // ordinary launch/fresh UX take over.
    const resumeSuppressed = localAtomcodeHome === null || localQoderHome === null;
    if (resumeSuppressed) rawResume = null;
    const envOpts = {
      env: localAtomcodeHome
        ? { ...cfg.env, ATOMCODE_HOME: localAtomcodeHome }
        : localQoderHome
          ? { ...cfg.env, QODER_CONFIG_DIR: localQoderHome }
          : cfg.env,
      envUnset: cfg.envUnset,
    };
    if (!resumeSuppressed) {
      resumeEnv = adapter.buildResumeCommandEnv?.(envOpts);
      resumeEnvUnset = adapter.buildResumeCommandEnvUnset?.(envOpts);
    }
  } catch (err) {
    // Adapter configuration error (e.g. an NCA home resolving to the filesystem
    // root). Surface it instead of falling through to a silent fresh launch.
    return {
      ok: false,
      error: 'adapter_error',
      cliId: cfg.cliId,
      detail: err instanceof Error ? err.message : String(err),
    };
  }

  const finalizeCommand = (command: string) => `${cd} && ${withResumeCommandEnv(`exec ${command}`, resumeEnv, resumeEnvUnset)}`;

  if (rawResume) {
    const decorated = cfg.cliLaunchMode
      ? decorateResumeForCliLaunchMode(rawResume, cfg.cliLaunchMode)
      : decorateResumeForWrapper(rawResume, cfg.wrapperCli, {
          ttadkModel: cfg.model,
          ttadkUseDefaultModelFlag: runtimeDecision.ttadkUseDefaultModelFlag,
        });
    if (cfg.cliLaunchMode === 'forge-traex') {
      if (!onPath('forge')) {
        return { ok: false, error: 'cli_unavailable', cliId: cfg.cliId, executable: 'forge' };
      }
      return { ok: true, mode: 'resume', executable: 'forge', command: finalizeCommand(decorated) };
    }
    if (cfg.wrapperCli?.trim()) {
      const executable = parseWrapperCli(cfg.wrapperCli)[0];
      if (!executable || !onPath(executable)) {
        return { ok: false, error: 'cli_unavailable', cliId: cfg.cliId, executable };
      }
      return { ok: true, mode: 'resume', executable, command: finalizeCommand(decorated) };
    }
    const executable = defaultLocalExecutable(cfg.cliId, adapter.resolvedBin, cfg.cliPathOverride);
    if (!executable || !onPath(executable)) {
      return { ok: false, error: 'cli_unavailable', cliId: cfg.cliId, executable: executable ?? cfg.cliId };
    }
    return { ok: true, mode: 'resume', executable, command: finalizeCommand(replaceFirstToken(rawResume, executable)) };
  }

  if (cfg.cliLaunchMode === 'forge-traex') {
    const { command, executable } = commandForForgeLaunch([]);
    if (!onPath(executable)) {
      return { ok: false, error: 'cli_unavailable', cliId: cfg.cliId, executable };
    }
    return { ok: true, mode: 'launch', executable, command: finalizeCommand(command) };
  }

  if (cfg.wrapperCli?.trim()) {
    const { command, executable } = commandForWrapperLaunch(
      cfg.wrapperCli, [], cfg.model, runtimeDecision.ttadkUseDefaultModelFlag,
    );
    if (!executable || !onPath(executable)) {
      return { ok: false, error: 'cli_unavailable', cliId: cfg.cliId, executable };
    }
    return { ok: true, mode: 'launch', executable, command: finalizeCommand(command) };
  }

  const executable = defaultLocalExecutable(cfg.cliId, adapter.resolvedBin, cfg.cliPathOverride);
  if (!executable) {
    return { ok: false, error: 'resume_unavailable', cliId: cfg.cliId };
  }
  if (!onPath(executable)) {
    return { ok: false, error: 'cli_unavailable', cliId: cfg.cliId, executable };
  }
  return { ok: true, mode: 'launch', executable, command: finalizeCommand(shellQuote(executable)) };
}

function spawnDetached(command: string, args: string[]): { ok: true } | { ok: false; error: string } {
  try {
    // Strip the daemon's graceful-exit sentinel: the launched terminal runs a
    // login shell → local AI CLI that could itself start a foreground botmux,
    // which would then exit 90 on a clean stop (a supervisor reads that as a
    // crash). Only the PM2-managed cores may carry the marker.
    const child = spawn(command, args, {
      detached: true,
      stdio: 'ignore',
      env: stripPm2GracefulExitMarker(process.env),
    });
    child.unref();
    return { ok: true };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}

function openOnMac(command: string): LocalTerminalOpenResult {
  if (!onPath('osascript')) return { ok: false, error: 'launcher_unavailable', detail: 'osascript not found', command };
  const args = [
    '-e', 'tell application "Terminal"',
    '-e', 'activate',
    '-e', `do script ${appleScriptString(command)}`,
    '-e', 'end tell',
  ];
  const launched = spawnDetached('osascript', args);
  if (!launched.ok) return { ok: false, error: 'spawn_failed', detail: launched.error, command };
  return { ok: true, backend: 'cli', command, launcher: 'Terminal.app' };
}

function openCodexApp(): LocalTerminalOpenResult {
  if (process.platform !== 'darwin') {
    return { ok: false, error: 'unsupported_platform', detail: process.platform, command: 'open -a Codex' };
  }
  if (!onPath('open')) return { ok: false, error: 'launcher_unavailable', detail: 'open not found', command: 'open -a Codex' };
  const launched = spawnSync('open', ['-a', 'Codex'], { stdio: 'ignore', timeout: 3000 });
  if (launched.status === 0) {
    return { ok: true, backend: 'app', command: 'open -a Codex', launcher: 'Codex.app' };
  }
  return {
    ok: false,
    error: 'launcher_unavailable',
    detail: launched.error?.message ?? 'Codex.app not found',
    command: 'open -a Codex',
  };
}

/** Per-emulator command forwarding: gnome-terminal wants `--`, xfce4-terminal
 *  `-x`, kitty / xdg-terminal-exec take the command as positional args, and the
 *  xterm lineage (konsole / alacritty / xterm and most others, including
 *  whatever BOTMUX_TERMINAL points at) wants `-e`. */
export function terminalLaunchArgs(terminalBase: string, shell: string, command: string): string[] {
  if (terminalBase === 'gnome-terminal') return ['--', shell, '-lc', command];
  if (terminalBase === 'xfce4-terminal') return ['-x', shell, '-lc', command];
  if (terminalBase === 'kitty' || terminalBase === 'xdg-terminal-exec') return [shell, '-lc', command];
  return ['-e', shell, '-lc', command];
}

function openOnLinux(command: string): LocalTerminalOpenResult {
  const shell = process.env.SHELL || 'bash';
  const preferred = process.env.BOTMUX_TERMINAL || process.env.TERMINAL;
  const candidates = [
    ...(preferred ? [preferred] : []),
    'xdg-terminal-exec',
    'gnome-terminal',
    'konsole',
    'xfce4-terminal',
    'kitty',
    'alacritty',
    'xterm',
  ];
  const terminal = candidates.find(onPath);
  if (!terminal) return { ok: false, error: 'launcher_unavailable', detail: 'no terminal launcher found', command };
  const base = terminal.split('/').pop() || terminal;
  const launched = spawnDetached(terminal, terminalLaunchArgs(base, shell, command));
  if (!launched.ok) return { ok: false, error: 'spawn_failed', detail: launched.error, command };
  return { ok: true, backend: 'cli', command, launcher: terminal };
}

/** Whether the daemon host can plausibly pop a native terminal window at all.
 *  Gates the card button so headless/server deployments don't carry a button
 *  that can only ever fail: macOS always qualifies (osascript + Terminal.app
 *  ship with the OS); Linux only with a GUI session (DISPLAY/WAYLAND_DISPLAY)
 *  or an explicit BOTMUX_TERMINAL/TERMINAL override. */
export function localTerminalCapable(): boolean {
  if (process.platform === 'darwin') return true;
  if (process.platform === 'linux') {
    return Boolean(process.env.DISPLAY || process.env.WAYLAND_DISPLAY || process.env.BOTMUX_TERMINAL || process.env.TERMINAL);
  }
  return false;
}

export async function openLocalTerminalForSession(
  ds: DaemonSession,
  probe: typeof probeTtadkDefaultModelFlag = probeTtadkDefaultModelFlag,
): Promise<LocalTerminalOpenResult> {
  const readProbeInput = () => {
    const cfg = effectiveCliConfig(ds);
    const env = {
      ...buildSessionChildEnv(process.env, cfg.envPolicy, cfg.envUnset),
      ...botInjectedEnv(cfg.env, cfg.envPolicy),
    };
    return { cfg, env };
  };
  const before = readProbeInput();
  const probed = await probe(before.cfg.wrapperCli, before.cfg.model, before.env);
  const after = readProbeInput();
  const ttadkUseDefaultModelFlag = probed
    && before.cfg.wrapperCli === after.cfg.wrapperCli
    && before.cfg.model === after.cfg.model
    && before.env.PATH === after.env.PATH;
  const cfg = after.cfg;
  const resolved = localCliCommandForSession(ds, { ttadkUseDefaultModelFlag });
  if (!resolved.ok && resolved.error === 'cli_unavailable' && isCodexFamily(cfg.cliId) && !cfg.wrapperCli?.trim()) {
    const app = openCodexApp();
    if (app.ok) return app;
    return { ...resolved, detail: app.detail ?? resolved.detail };
  }
  if (!resolved.ok) return resolved;
  if (process.platform === 'darwin') return openOnMac(resolved.command);
  if (process.platform === 'linux') return openOnLinux(resolved.command);
  return { ok: false, error: 'unsupported_platform', detail: process.platform, command: resolved.command };
}

import { execFile } from 'node:child_process';
import { chmod, lstat, mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { isAbsolute, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { CliAdapter, CliId } from '../adapters/cli/types.js';
import { decorateResumeForCliLaunchMode } from '../core/cli-launch-mode.js';
import { resolveSessionCliConfigDir } from '../core/cli-config-dir.js';
import { createCliAdapterSync } from '../adapters/cli/registry.js';
import { withResumeCommandEnv } from '../adapters/cli/resume-command-env.js';
import { getBot } from '../bot-registry.js';
import { config } from '../config.js';
import { localTerminalCapable } from '../core/local-terminal-opener.js';
import type { DaemonSession } from '../core/types.js';
import { getSessionPersistentBackendType, persistentBackendTargetForSession } from '../core/persistent-backend.js';
import { readGlobalConfig, type LocalCliOpenMode } from '../global-config.js';
import { resolveCliSpawn } from '../core/self-spawn.js';
import { probeHcAvailability } from '../setup/ensure-hc.js';
import { atomcodeLocalResumeHomeForSession } from './atomcode-launch-home.js';
import { qoderLocalResumeConfigDirForSession } from './qoder-launch-home.js';

export const LOCAL_CLI_IDS = [
  'claude-code',
  'seed',
  'relay',
  'aiden',
  'coco',
  'codex',
  'cursor',
  'genius',
  'opencode',
  'opencode2',
  'mimocode',
  'antigravity',
  'mtr',
  'hermes',
  'traex',
  'pi',
  'copilot',
  'oh-my-pi',
  'kimi',
  'grok',
  'zcode',
  'doubao',
  'codebuddy',
  'qodercli',
  'atomcode',
] as const satisfies readonly CliId[];

export type LocalCliId = typeof LOCAL_CLI_IDS[number];

const LOCAL_CLI_ID_SET = new Set<CliId>(LOCAL_CLI_IDS);

const RESUME_COMMAND_PREFIXES: Record<Exclude<LocalCliId, 'oh-my-pi'>, string> = {
  'claude-code': 'claude --resume',
  'seed': 'seed --resume',
  'relay': 'relay --resume',
  'aiden': 'aiden --resume',
  'coco': 'coco --resume',
  'codex': 'codex resume',
  'cursor': 'cursor-agent --resume',
  'genius': 'genius --resume',
  'opencode': 'opencode -s',
  'opencode2': 'opencode2 -s',
  'mimocode': 'mimo -s',
  'antigravity': 'agy --conversation',
  'mtr': 'mtr --session',
  'hermes': 'hermes --resume',
  'traex': 'traex resume',
  'pi': 'pi --session-id',
  'copilot': 'copilot --resume',
  // Kimi 0.31 has no --resume; -S/--session resumes an existing session_<uuid>.
  'kimi': 'kimi --session',
  'grok': 'grok --resume',
  'zcode': 'zcode --resume',
  'doubao': 'doubao --resume',
  'codebuddy': 'codebuddy --resume',
  'qodercli': 'qodercli --resume',
  'atomcode': 'atomcode resume',
};

type AdoptedMetadata = NonNullable<DaemonSession['adoptedFrom']> | NonNullable<DaemonSession['session']['adoptedFrom']>;

export type LocalCliOpenError =
  | 'unsupported_cli'
  | 'unsupported_platform'
  | 'terminal_unavailable'
  | 'missing_working_dir'
  | 'missing_resume_id'
  | 'unsupported_backend'
  | 'missing_attach_target';

export type LocalCliOpenResult =
  | { ok: true; command: string }
  | { ok: false; error: LocalCliOpenError; message: string };

export type LocalCliPreflightResult = LocalCliOpenResult;

export interface LocalCliOpenerDeps {
  platform?: NodeJS.Platform;
  mode?: LocalCliOpenMode;
  adapterFactory?: (
    cliId: LocalCliId,
  ) => Pick<CliAdapter, 'buildResumeCommand' | 'buildResumeCommandEnv' | 'buildResumeCommandEnvUnset'>;
  runOsascript?: (args: string[]) => Promise<{ ok: boolean; stderr?: string }>;
  /** Launch-Services fallback: opens a .command file with a terminal app.
   *  Used when AppleScript is blocked by missing Automation permission
   *  (e.g. the daemon runs under PM2/launchd, so TCC never prompts). */
  runOpenCommand?: (args: string[]) => Promise<{ ok: boolean; stderr?: string }>;
}

const OSASCRIPT = '/usr/bin/osascript';
const OPEN = '/usr/bin/open';
// In production this module lives at dist/services/local-cli-opener.js. Source
// tests/dev daemons import src/services/local-cli-opener.ts instead, but their
// terminal must still execute the checkout's built dist/cli.js (plain Node
// cannot execute cli.ts without the tsx loader). Pin this exact install rather
// than trusting whichever `botmux` happens to come first in the user's PATH.
const CLI_ENTRYPOINT = fileURLToPath(new URL(
  import.meta.url.endsWith('.ts') ? '../../dist/cli.js' : '../cli.js',
  import.meta.url,
));
const OPEN_TARGETS = [
  { label: 'iTerm', bundleId: 'com.googlecode.iterm2' },
  { label: 'Terminal.app', bundleId: 'com.apple.Terminal' },
] as const;
const COMMAND_FILE_PREFIX = 'botmux-open-command-';
const COMMAND_DIR_PATTERN = /^botmux-open-command-[A-Za-z0-9]{6}$/;
const LEGACY_COMMAND_DIR_PATTERN = /^botmux-open-[A-Za-z0-9]{6}$/;
const COMMAND_FILE_TTL_MS = 24 * 60 * 60 * 1000;
const ITERM_TARGETS = [
  'application "/Applications/iTerm.app"',
  'application id "com.googlecode.iterm2"',
  'application "iTerm"',
] as const;
const TERMINAL_TARGETS = [
  'application "/System/Applications/Utilities/Terminal.app"',
  'application id "com.apple.Terminal"',
] as const;

function fail(error: LocalCliOpenError, message: string): LocalCliOpenResult {
  return { ok: false, error, message };
}

export function supportsLocalCliOpen(cliId: string | undefined): cliId is LocalCliId {
  return !!cliId && LOCAL_CLI_ID_SET.has(cliId as CliId);
}

/** The iTerm-first opener is intentionally macOS-only. Keep the generic host
 *  capability check as well so the policy stays aligned with native-terminal
 *  availability if that check becomes stricter later. */
export function isLocalCliOpenCapable(): boolean {
  return process.platform === 'darwin' && localTerminalCapable();
}

export function isLocalCliOpenConfigured(): boolean {
  return readGlobalConfig().dashboard?.enableLocalCliOpen === true;
}

export function localCliOpenMode(): LocalCliOpenMode {
  return readGlobalConfig().dashboard?.localCliOpenMode ?? 'attach';
}

export function isLocalCliOpenEnabled(): boolean {
  return isLocalCliOpenConfigured() && isLocalCliOpenCapable();
}

function localCliId(cliId: string | undefined): LocalCliId | undefined {
  return supportsLocalCliOpen(cliId) ? cliId : undefined;
}

export function shellQuote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

export function appleScriptQuote(value: string): string {
  return `"${value
    .replace(/\\/g, '\\\\')
    .replace(/"/g, '\\"')
    .replace(/\r/g, '\\r')
    .replace(/\n/g, '\\n')}"`;
}

function sessionWorkingDir(ds: DaemonSession): string | undefined {
  return ds.workingDir ?? ds.session.workingDir ?? ds.adoptedFrom?.cwd ?? ds.session.adoptedFrom?.cwd;
}

function nativeResumeId(ds: DaemonSession): string | undefined {
  return ds.adoptedFrom?.sessionId ?? ds.session.adoptedFrom?.sessionId ?? ds.session.cliSessionId;
}

function frozenRuntimeExecutable(ds: DaemonSession, cliId: LocalCliId): string | undefined {
  // Runtime executable replacement is a Codex-compatible-runtime capability,
  // not a generic interpretation of legacy path snapshots from other adapters.
  if (cliId !== 'codex') return undefined;
  const runtime = ds.session.cliRuntime;
  if (runtime) {
    return runtime.source === 'configured' || runtime.source === 'legacy-path'
      ? runtime.executable
      : undefined;
  }
  // Sessions frozen by an older botmux may predate cliRuntime snapshots and
  // carry only their historical path. Never borrow the live bot's runtime.
  const legacyPath = ds.session.cliPathOverride;
  return legacyPath?.trim() ? legacyPath : undefined;
}

function adoptedMetadata(ds: DaemonSession): AdoptedMetadata | undefined {
  return ds.adoptedFrom ?? ds.session.adoptedFrom;
}

function quoteKnownResumeCommand(cliId: LocalCliId, raw: string): string | null {
  if (cliId === 'oh-my-pi') {
    const quotedPath = String.raw`'(?:[^']|'\\'')*'`;
    const match = new RegExp(
      `^omp --resume (${quotedPath}) --session-dir (${quotedPath})(?![\\s\\S])`,
    ).exec(raw);
    if (!match) return null;
    const decodePath = (token: string): string | null => {
      const value = token.slice(1, -1).split("'\\''").join("'");
      return isAbsolute(value) && shellQuote(value) === token ? value : null;
    };
    return decodePath(match[1]) !== null && decodePath(match[2]) !== null ? raw : null;
  }
  if (cliId === 'pi' && raw.includes(' --session-dir ')) {
    // A session that keeps its history in its own dir (it ran under the file
    // sandbox): both values come quoted from the adapter.
    const quoted = String.raw`'(?:[^']|'\\'')*'`;
    const match = new RegExp(`^pi --session-id (${quoted}) --session-dir (${quoted})(?![\\s\\S])`).exec(raw);
    if (!match) return null;
    const decode = (token: string): string => token.slice(1, -1).split("'\\''").join("'");
    const dir = decode(match[2]);
    return decode(match[1]) && isAbsolute(dir) && shellQuote(dir) === match[2] ? raw : null;
  }
  if (cliId === 'qodercli') {
    const quoted = String.raw`'(?:[^']|'\\'')*'`;
    const quotedMatch = new RegExp(`^qodercli --resume([= ])(${quoted})(?![\\s\\S])`).exec(raw);
    if (quotedMatch) {
      const sid = quotedMatch[2].slice(1, -1).split("'\\''").join("'");
      return sid && shellQuote(sid) === quotedMatch[2] ? raw : null;
    }
    const spacePrefix = `${RESUME_COMMAND_PREFIXES.qodercli} `;
    if (!raw.startsWith(spacePrefix)) return null;
    const sid = raw.slice(spacePrefix.length).trim();
    // Reject malformed/trailing-payload single-quoted forms (e.g. `'sid'; pwn`).
    if (!sid || sid.startsWith("'")) return null;
    return `${RESUME_COMMAND_PREFIXES.qodercli} ${shellQuote(sid)}`;
  }
  if (cliId === 'atomcode') {
    const quoted = String.raw`'(?:[^']|'\\'')*'`;
    const quotedMatch = new RegExp(`^atomcode resume (${quoted})(?![\\s\\S])`).exec(raw);
    if (quotedMatch) {
      const sid = quotedMatch[1].slice(1, -1).split("'\\''").join("'");
      return sid && shellQuote(sid) === quotedMatch[1] ? raw : null;
    }
    const spacePrefix = `${RESUME_COMMAND_PREFIXES.atomcode} `;
    if (!raw.startsWith(spacePrefix)) return null;
    const sid = raw.slice(spacePrefix.length).trim();
    // Reject malformed/trailing-payload single-quoted forms (e.g. `'sid'; pwn`).
    if (!sid || sid.startsWith("'")) return null;
    return `${RESUME_COMMAND_PREFIXES.atomcode} ${shellQuote(sid)}`;
  }
  const prefix = `${RESUME_COMMAND_PREFIXES[cliId]} `;
  if (!raw.startsWith(prefix)) return null;
  const sid = raw.slice(prefix.length).trim();
  if (!sid) return null;
  return `${RESUME_COMMAND_PREFIXES[cliId]} ${shellQuote(sid)}`;
}

function replaceFrozenResumeExecutable(
  cliId: LocalCliId,
  command: string,
  executable: string | undefined,
): string {
  // Codex-compatible runtimes currently exist only for the Codex adapter.
  // Resume with the executable frozen into this session instead of whichever
  // distribution happens to provide the host's current `codex` command.
  if (cliId !== 'codex' || !executable) return command;
  const officialPrefix = 'codex ';
  if (!command.startsWith(officialPrefix)) return command;
  return `${shellQuote(executable)} ${command.slice(officialPrefix.length)}`;
}

export function buildItermAppleScript(command: string, tellTarget: string = ITERM_TARGETS[0]): string {
  return [
    `tell ${tellTarget}`,
    '  activate',
    '  set newWindow to (create window with default profile)',
    '  tell current session of newWindow',
    `    write text ${appleScriptQuote(command)}`,
    '  end tell',
    'end tell',
  ].join('\n');
}

export function buildTerminalAppleScript(command: string, tellTarget: string = TERMINAL_TARGETS[0]): string {
  return [
    `tell ${tellTarget}`,
    '  activate',
    `  do script ${appleScriptQuote(command)}`,
    'end tell',
  ].join('\n');
}

export function buildLocalCliOpenCommand(
  ds: DaemonSession,
  opts: { cliId?: CliId; mode?: LocalCliOpenMode; adapterFactory?: LocalCliOpenerDeps['adapterFactory'] } = {},
): LocalCliOpenResult {
  const mode = opts.mode ?? localCliOpenMode();
  if (mode === 'attach') return buildLocalCliAttachCommand(ds);
  return buildLocalCliResumeCommand(ds, opts);
}

function safeAttachAtom(value: string | undefined): string | undefined {
  const v = value?.trim();
  return v && /^[A-Za-z0-9][A-Za-z0-9._:-]*$/.test(v) ? v : undefined;
}

function buildManagedAttachCommand(ds: DaemonSession): LocalCliOpenResult {
  const backendType = getSessionPersistentBackendType(ds);
  if (!backendType) {
    return fail('unsupported_backend', 'This session backend does not provide a safe local attach command.');
  }
  const target = persistentBackendTargetForSession(ds);
  if (!target) {
    return fail('missing_attach_target', 'This session has no persistent backend attach target.');
  }
  if (backendType === 'tmux') {
    // A session created after the dedicated socket lives on `-L <socketName>`;
    // older rows (no socketName) stay on the default server.
    const socket = target.backendType === 'tmux' && target.socketName !== undefined
      ? ` -L ${shellQuote(target.socketName)}`
      : '';
    return { ok: true, command: `tmux${socket} attach-session -t ${shellQuote(`=${target.sessionName}`)}` };
  }
  if (backendType === 'herdr') {
    if (target.backendType === 'herdr' && target.agentName) {
      return {
        ok: true,
        command: `herdr --session ${shellQuote(target.sessionName)} agent attach ${shellQuote(target.agentName)}`,
      };
    }
    return { ok: true, command: `herdr session attach ${shellQuote(target.sessionName)}` };
  }
  if (target.backendType === 'zmx') {
    const socketEnv = (target.socketDir === undefined ? ['ZMX_DIR', 'XDG_RUNTIME_DIR', 'TMPDIR'] : [])
      .flatMap((key) => process.env[key] ? [`export ${key}=${shellQuote(process.env[key]!)}`] : []);
    const prelude = [
      'unset ZMX_SESSION ZMX_SESSION_PREFIX',
      ...socketEnv,
    ].join('; ');
    const attach = resolveCliSpawn(CLI_ENTRYPOINT, [
      '__zmx-attach-managed',
      target.sessionName,
      ds.session.sessionId,
      ...(target.socketDir !== undefined ? [target.socketDir] : []),
    ]);
    const helper = [attach.command, ...attach.args].map(shellQuote).join(' ');
    return {
      ok: true,
      command: `${prelude}; exec ${helper}`,
    };
  }
  if (target.backendType === 'hc') {
    if (!target.socket || !target.hcSession.trim()) {
      return fail('missing_attach_target', 'This hc session has no recorded hc core socket.');
    }
    // The helper verifies the labels and attaches by address; pinning the binary
    // this daemon drives keeps a login shell's PATH from picking another hc.
    const hc = probeHcAvailability();
    const attach = resolveCliSpawn(CLI_ENTRYPOINT, [
      '__hc-attach-managed',
      target.sessionName,
      ds.session.sessionId,
      target.hcSession,
      target.socket,
    ]);
    const helper = [attach.command, ...attach.args].map(shellQuote).join(' ');
    return {
      ok: true,
      command: hc.ok ? `export BOTMUX_HC_BIN=${shellQuote(hc.bin)}; exec ${helper}` : `exec ${helper}`,
    };
  }
  return fail('unsupported_backend', 'This session backend does not provide a safe local attach command.');
}

/** Adopted tmux is deliberately never opened locally, regardless of metadata:
 *  the pane coordinates captured at adopt time (`tmuxTarget` / `originalCliPid`)
 *  can be stale or reused by the time the user clicks, so there is no reliably
 *  safe attach target. Always fails closed — resume mode is the supported path
 *  for these sessions. */
function buildAdoptedTmuxAttachCommand(_adopted: AdoptedMetadata): LocalCliOpenResult {
  return fail('missing_attach_target', 'Adopted tmux sessions are not opened locally because pane targets can be stale or reused.');
}

function buildAdoptedHerdrAttachCommand(adopted: AdoptedMetadata): LocalCliOpenResult {
  const sessionName = safeAttachAtom(adopted.herdrSessionName);
  const terminalId = safeAttachAtom(adopted.herdrTerminalId);
  if (sessionName && terminalId) {
    return { ok: true, command: `herdr --session ${shellQuote(sessionName)} terminal attach ${shellQuote(terminalId)}` };
  }

  return fail('missing_attach_target', 'Adopted Herdr session metadata has no reliable scoped session and terminal target.');
}

export function buildLocalCliAttachCommand(ds: DaemonSession): LocalCliOpenResult {
  const adopted = adoptedMetadata(ds);
  if (!adopted) return buildManagedAttachCommand(ds);

  if (adopted.source === 'herdr' || adopted.herdrSessionName || adopted.herdrTerminalId || adopted.herdrPaneId || adopted.herdrTarget) {
    return buildAdoptedHerdrAttachCommand(adopted);
  }
  if (adopted.source === 'zellij' || adopted.zellijPaneId || adopted.zellijSession) {
    return fail('unsupported_backend', 'Adopted zellij sessions do not provide a safe local attach command yet.');
  }
  return buildAdoptedTmuxAttachCommand(adopted);
}

function buildLocalCliResumeCommand(
  ds: DaemonSession,
  opts: { cliId?: CliId; adapterFactory?: LocalCliOpenerDeps['adapterFactory'] } = {},
): LocalCliOpenResult {
  const cliId = localCliId(opts.cliId ?? ds.session.cliId ?? ds.adoptedFrom?.cliId ?? ds.session.adoptedFrom?.cliId);
  if (!cliId) return fail('unsupported_cli', 'This CLI does not provide a supported local resume command.');

  const workingDir = sessionWorkingDir(ds);
  if (!workingDir) return fail('missing_working_dir', 'Session working directory is missing.');

  const runtimeExecutable = frozenRuntimeExecutable(ds, cliId);
  const adapter = opts.adapterFactory?.(cliId) ?? createCliAdapterSync(cliId, runtimeExecutable, {
    configDir: resolveSessionCliConfigDir({
      cliId,
      agentFrozen: ds.session.agentFrozen,
      sessionCliConfigDir: ds.session.cliConfigDir,
      codexProfileHome: ds.session.codexProfileHome,
      adoptedFrom: ds.session.adoptedFrom || ds.adoptedFrom,
      cliLaunchSnapshot: ds.session.cliLaunchSnapshot,
      cliInstanceBinding: ds.session.cliInstanceBinding,
    }),
  });
  const rawResume = adapter.buildResumeCommand?.({
    sessionId: ds.session.sessionId,
    cliSessionId: nativeResumeId(ds),
  });
  if (!rawResume) return fail('missing_resume_id', `${cliId} does not have a resumable session id yet.`);

  const quotedResumeCommand = quoteKnownResumeCommand(cliId, rawResume);
  if (!quotedResumeCommand) return fail('missing_resume_id', `${cliId} returned an unsupported resume command.`);
  const resumeCommand = replaceFrozenResumeExecutable(cliId, quotedResumeCommand, runtimeExecutable);
  const launchMode = ds.session.cliLaunchMode ?? ds.initConfig?.cliLaunchMode;
  const decoratedResumeCommand = decorateResumeForCliLaunchMode(resumeCommand, launchMode);

  let botCfg: {
    env?: Record<string, string>;
    envUnset?: readonly string[];
    wrapperCli?: string;
    readIsolation?: boolean;
  } | undefined;
  try { botCfg = getBot(ds.larkAppId).config; } catch { /* tests / deregistered bot */ }
  const skipBotSet = !!(ds.session.cliLaunchSnapshot || ds.session.cliInstanceBinding);
  const configuredEnv = ds.initConfig?.env ?? (skipBotSet ? undefined : botCfg?.env);
  const configuredEnvUnset = ds.initConfig?.envUnset ?? botCfg?.envUnset;
  const sessionDataDir = process.env.SESSION_DATA_DIR ?? config.session.dataDir;
  const localAtomcodeHome = cliId === 'atomcode'
    ? atomcodeLocalResumeHomeForSession({
        larkAppId: ds.larkAppId,
        session: ds.session,
        initConfig: ds.initConfig,
        cliId,
        // Uniform live-bot fallback across all three surfaces; the resolver
        // honors explicit initConfig.readIsolation:false precedence itself.
        botReadIsolation: botCfg?.readIsolation,
        botWrapperCli: botCfg?.wrapperCli,
        sessionDataDir,
        env: configuredEnv,
        envUnset: configuredEnvUnset,
        // Use the same adopt-aware id/cwd the raw resume command and `cd` use.
        cliSessionIdOverride: nativeResumeId(ds),
        workingDirOverride: workingDir,
      })
    : undefined;
  // A redirected AtomCode session with an unsafe path chain or unconstructible
  // isolated root must not emit an exact-resume against the host default root.
  if (localAtomcodeHome === null) {
    return fail('missing_resume_id', 'AtomCode isolated resume root is unavailable or unsafe; exact resume suppressed.');
  }
  const localQoderHome = cliId === 'qodercli'
    ? qoderLocalResumeConfigDirForSession({
        larkAppId: ds.larkAppId,
        session: ds.session,
        initConfig: ds.initConfig,
        cliId,
        // Uniform live-bot fallback across all three surfaces; the resolver
        // honors explicit initConfig.readIsolation:false precedence itself.
        botReadIsolation: botCfg?.readIsolation,
        botWrapperCli: botCfg?.wrapperCli,
        sessionDataDir,
        env: configuredEnv,
        envUnset: configuredEnvUnset,
        // Use the same adopt-aware id/cwd the raw resume command and `cd` use.
        cliSessionIdOverride: nativeResumeId(ds),
        workingDirOverride: workingDir,
      })
    : undefined;
  // A redirected Qoder session with an unsafe path chain or no conclusively
  // valid target must not emit an exact-resume against the host default root.
  if (localQoderHome === null) {
    return fail('missing_resume_id', 'Qoder isolated resume root is unavailable or unsafe; exact resume suppressed.');
  }
  const envOpts = {
    env: localAtomcodeHome
      ? { ...configuredEnv, ATOMCODE_HOME: localAtomcodeHome }
      : localQoderHome
        ? { ...configuredEnv, QODER_CONFIG_DIR: localQoderHome }
        : configuredEnv,
    envUnset: configuredEnvUnset,
  };
  const finalResumeCommand = withResumeCommandEnv(
    decoratedResumeCommand,
    adapter.buildResumeCommandEnv?.(envOpts),
    adapter.buildResumeCommandEnvUnset?.(envOpts),
  );

  return { ok: true, command: `cd ${shellQuote(workingDir)} && ${finalResumeCommand}` };
}

/** Pure preflight for local CLI opening. It performs the same attach/resume
 *  target resolution as the real opener, but never launches AppleScript. */
export function preflightLocalCliOpen(
  ds: DaemonSession,
  opts: { cliId?: CliId; mode?: LocalCliOpenMode; adapterFactory?: LocalCliOpenerDeps['adapterFactory'] } = {},
): LocalCliPreflightResult {
  try {
    return buildLocalCliOpenCommand(ds, opts);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return fail('missing_resume_id', message || 'This CLI does not have a resumable session id yet.');
  }
}

export function isLocalCliOpenReady(
  ds: DaemonSession,
  opts: { cliId?: CliId; mode?: LocalCliOpenMode; adapterFactory?: LocalCliOpenerDeps['adapterFactory'] } = {},
): boolean {
  return preflightLocalCliOpen(ds, opts).ok;
}

function defaultRunOsascript(args: string[]): Promise<{ ok: boolean; stderr?: string }> {
  return new Promise((resolve) => {
    execFile(OSASCRIPT, args, { timeout: 15_000 }, (err, _stdout, stderr) => {
      resolve({ ok: !err, stderr: stderr?.trim() || (err ? String(err) : undefined) });
    });
  });
}

function terminalUnavailableMessage(errors: string[]): string {
  const detail = [...errors].reverse().find((e) => e.trim().length > 0);
  const base = 'Neither iTerm nor Terminal.app could be opened with AppleScript or Launch Services.';
  return detail
    ? `${base} Ensure a supported terminal is available or allow Automation access, then retry. Last error: ${detail}`
    : `${base} Ensure a supported terminal is available or allow Automation access, then retry.`;
}

function defaultRunOpenCommand(args: string[]): Promise<{ ok: boolean; stderr?: string }> {
  return new Promise((resolve) => {
    execFile(OPEN, args, { timeout: 10_000 }, (err, _stdout, stderr) => {
      resolve({ ok: !err, stderr: stderr?.trim() || (err ? String(err) : undefined) });
    });
  });
}

async function removeCommandDir(dir: string): Promise<void> {
  try {
    await rm(dir, { recursive: true, force: true });
  } catch {
    // Best-effort cleanup: a stale sweep on a later launch gets another chance.
  }
}

function isCommandDirName(name: string): boolean {
  return COMMAND_DIR_PATTERN.test(name) || LEGACY_COMMAND_DIR_PATTERN.test(name);
}

async function cleanupStaleCommandDirs(root: string, now: number = Date.now()): Promise<void> {
  let entries;
  try {
    entries = await readdir(root, { withFileTypes: true });
  } catch {
    return;
  }

  for (const entry of entries) {
    if (!entry.isDirectory() || !isCommandDirName(entry.name)) continue;
    const dir = join(root, entry.name);
    try {
      const info = await lstat(dir);
      if (now - info.mtimeMs >= COMMAND_FILE_TTL_MS) await removeCommandDir(dir);
    } catch {
      // The directory may have been removed by the launched script.
    }
  }
}

function scheduleCommandDirCleanup(dir: string): void {
  const timer = setTimeout(() => {
    void removeCommandDir(dir);
  }, COMMAND_FILE_TTL_MS);
  timer.unref();
}

/** Launch-Services fallback: write the command to a .command file and open it
 *  with iTerm or Terminal.app. The script removes its own private temp directory
 *  only after the terminal begins executing it, avoiding a race with the
 *  asynchronous Launch Services request and iTerm's confirmation dialog. */
async function openViaCommandFile(
  command: string,
  runOpen: LocalCliOpenerDeps['runOpenCommand'],
): Promise<LocalCliOpenResult> {
  const root = tmpdir();
  await cleanupStaleCommandDirs(root);

  let dir: string | undefined;
  try {
    dir = await mkdtemp(join(root, COMMAND_FILE_PREFIX));
    const scriptPath = join(dir, 'open-cli.command');
    const cleanup = `/bin/rm -rf -- ${shellQuote(dir)} >/dev/null 2>&1 || true`;
    // Launch Services may start the script with its containing directory as cwd.
    // Leave it before self-deleting so attach commands do not inherit a removed cwd.
    await writeFile(scriptPath, `#!/bin/bash\ncd /\n${cleanup}\n${command}\n`, { mode: 0o700 });
    await chmod(scriptPath, 0o700);
  } catch (err) {
    if (dir) await removeCommandDir(dir);
    return fail('terminal_unavailable', `Failed to create command file: ${err instanceof Error ? err.message : String(err)}`);
  }

  const scriptPath = join(dir, 'open-cli.command');
  const openFn = runOpen ?? defaultRunOpenCommand;
  const launchErrors: string[] = [];
  for (const target of OPEN_TARGETS) {
    let opened: { ok: boolean; stderr?: string };
    try {
      opened = await openFn(['-b', target.bundleId, scriptPath]);
    } catch (err) {
      opened = { ok: false, stderr: err instanceof Error ? err.message : String(err) };
    }
    if (opened.ok) {
      scheduleCommandDirCleanup(dir);
      return { ok: true, command };
    }
    launchErrors.push(`${target.label}: ${opened.stderr?.trim() || `${OPEN} failed`}`);
  }

  await removeCommandDir(dir);
  return fail('terminal_unavailable', launchErrors.join('; '));
}

export async function openLocalCliInIterm(
  ds: DaemonSession,
  deps: LocalCliOpenerDeps & { cliId?: CliId } = {},
): Promise<LocalCliOpenResult> {
  const platform = deps.platform ?? process.platform;
  if (platform !== 'darwin') {
    return fail('unsupported_platform', 'Opening a local CLI is only supported on macOS.');
  }

  const built = buildLocalCliOpenCommand(ds, { cliId: deps.cliId, mode: deps.mode, adapterFactory: deps.adapterFactory });
  if (!built.ok) return built;

  const runOsascript = deps.runOsascript ?? defaultRunOsascript;
  const errors: string[] = [];
  for (const target of ITERM_TARGETS) {
    const launched = await runOsascript(['-e', buildItermAppleScript(built.command, target)]);
    if (launched.ok) return built;
    if (launched.stderr) errors.push(launched.stderr);
  }

  for (const target of TERMINAL_TARGETS) {
    const launched = await runOsascript(['-e', buildTerminalAppleScript(built.command, target)]);
    if (launched.ok) return built;
    if (launched.stderr) errors.push(launched.stderr);
  }

  // AppleScript failed (typically -1743 Automation permission denied).
  // Fall back to Launch Services: open a self-cleaning .command file with iTerm
  // or Terminal.app. This does not need Automation permission, which covers
  // PM2/launchd environments where TCC never prompts for the daemon process.
  const fallback = await openViaCommandFile(built.command, deps.runOpenCommand);
  if (fallback.ok) return fallback;
  errors.push(fallback.message);

  return fail('terminal_unavailable', terminalUnavailableMessage(errors));
}

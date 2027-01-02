#!/usr/bin/env node
/**
 * dsh-runner: botmux runner for deepseek-harness (dsh).
 *
 * botmux spawns this with node (see adapters/cli/dsh.ts). It bridges two
 * protocols:
 *
 *   botmux side (stdin/stdout):
 *     - input frames:  `::botmux-dsh:<base64(JSON)>\n` one per user message
 *     - output:        display lines + OSC control frames
 *                      (`\x1b]777;botmux:<kind>:<base64>\x07`, see
 *                      adapters/cli/runner-control-channel.ts)
 *
 *   dsh side (child `dsh --profile <name>` process, newline-delimited JSON-RPC):
 *     - requests:  initialize / session/resume / session/prompt / shutdown
 *     - notifications: session.event (full event stream), session.status,
 *                      subagent.started, subagent.finished
 *
 * One runner process owns one dsh session (a fixed sessionId reused across
 * prompts, so the connection stays multi-turn). Ordinary completion is driven
 * by `session.status: idle`; when local subagents are active, the native
 * `session/wait` RPC instead owns the root+descendant quiescence boundary.
 * The agent's final text is accumulated from assistant/message events and
 * delivered to botmux as a `final` control frame; tool calls render as progress
 * lines. A native turn started autonomously after that settlement (Goal rounds,
 * or continuations on older servers) is captured separately and delivered as a
 * `follow_up` frame under the original Botmux turn, without settling it twice.
 *
 * The SDK protocol has no cancel: an explicitly configured turn watchdog
 * reaps wedged turns, killing the child so botmux restarts the runner
 * (the next runner restores the exact native session with session/resume).
 */
import { spawn, spawnSync, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { closeSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { isAbsolute, join, resolve } from 'node:path';
import { parse as parseYaml } from 'yaml';
import { RunnerControlWriter } from './adapters/cli/runner-control-channel.js';
import { larkToolPromptFromEnv } from './core/lark-tool-binding.js';
import { resolveBotmuxDataDir } from './core/data-dir.js';
import { dshWebUrl } from './services/dsh-web-gateway.js';
import { DshWebSession } from './services/dsh-web-session.js';
import { registerPromptOverrideResolver } from './skills/effective-builtins.js';
import { t } from './i18n/index.js';
import { JsonRpcStdioCore } from './utils/jsonrpc-stdio.js';
import { errorMessage } from './utils/error-message.js';
import { atomicWriteFileSync } from './utils/atomic-write.js';
import { withFileLockSync } from './utils/file-lock.js';
import { createRunnerTerminal } from './runner-common.js';
import { parseArgs, MAX_TURN_TIMEOUT_MS, type Args } from './dsh-runner-args.js';
import { appendPendingNotification } from './dsh-runner-pending.js';
import { resolveDshModel } from './dsh-runner-config.js';
import { cotEntriesFromAssistantMessage, cotEntryFromToolCall, cotEntryFromToolResult } from './services/dsh-cot.js';
import { createDshProcessAttestationFd } from './services/dsh-process-attestation.js';
import { DSH_TEST_READY_FLUSH_BARRIER_ENV, parseDshTestReadyFlushBarrierContent } from './services/dsh-test-barrier.js';

const DSH_MARKER = '::botmux-dsh:';
const EMPTY_TURN_REPLY = 'DeepSeek Harness 已结束本轮处理，但没有生成最终回复；无法确认任务是否成功，请查看会话执行记录。';
/**
 * Total-duration cap for an explicitly armed watchdog, as a multiple of the
 * configured idle window. The idle timer alone is refreshable forever — a turn
 * that emits a tool event every cycle would never be reaped — so the hard cap
 * bounds even chatty turns. A surviving turn must produce at least one
 * tool/assistant event per idle window, hence the cap is expressed in windows:
 * 4 windows is the budget for a long but bounded tool chain (e.g. a 10-minute
 * idle setting caps the turn at 40 minutes). The number is an operations
 * ceiling, not a protocol constant: operators tighten it by configuring a
 * smaller idle timeout, which shrinks the hard cap proportionally.
 */
const MAX_TURN_DURATION_MULTIPLIER = 4;
const HANDSHAKE_TIMEOUT_MS = 30_000;
// Native runtime and plugin loading can take longer than RPCs to a ready SDK.
const INITIALIZE_TIMEOUT_MS = 60_000;
const INITIALIZE_RETRY_INTERVAL_MS = 1_000;
const PROMPT_ACK_TIMEOUT_MS = 30_000;
const SHUTDOWN_GRACE_MS = 2_000;
const DEFAULT_MAX_TOKENS = 49152;

/** Default dsh profile name used when none is specified. The profile lives
 *  under ~/.dsh/profiles/<name>/ and follows the standard dsh profile layout:
 *  cordis.yml (empty) + cordis.patch.yml (the full plugin composition). */
const DEFAULT_DSH_PROFILE = 'botmux';
const DSH_SDK_JSONRPC_SERVER_PACKAGE = '@deepseek-ai/dsh-sdk-jsonrpc-server';
const DSH_SDK_PROTOCOL_PACKAGE = '@deepseek-ai/dsh-sdk-protocol';
const DSH_TOOL_ASK_USER_PACKAGE = '@deepseek-ai/dsh-tool-ask-user';
const DSH_SDK_JSONRPC_SERVER_DEP = '^0.1.1-rc.1';
const DSH_TOOL_ASK_USER_DEP = '^0.1.1-rc.1';

interface TurnCapture {
  textBuffer: string;
  usage?: DshUsage;
  toolNames: Map<string, string>;
  /** Set from a turn/end event whose reason is an error, so a failed turn
   *  surfaces in the reply instead of completing with an empty final. */
  turnError?: string;
  failureCode?: 'cancelled' | 'execution_failed';
}

interface PendingTurn extends TurnCapture {
  resolve: () => void;
  reject: (err: Error) => void;
  startedAtMs: number;
  timer?: NodeJS.Timeout;
  hardTimer?: NodeJS.Timeout;
  /** Botmux logical turn that owns this native prompt and any autonomous
   *  continuations observed before the next user prompt. */
  turnId?: string;
  /** Native subagent work changes the meaning of the first root idle: it is a
   *  yield, not quiescence. This request is the runtime-owned settlement fence. */
  quiescenceRequested?: boolean;
  /** Native turn currently supplying textBuffer. Usage deliberately spans
   *  native turns, but transitional text from an earlier yield must not become
   *  the final answer when a later summary turn produces no text. */
  nativeTurn?: number;
  /** Only the currently bound native turn's own terminal permits its idle to
   *  settle this user prompt. Later summary turns reset this edge. */
  nativeTurnEnded?: boolean;
  /** Set from the session/prompt ACK; the turn only owns events at/after
   *  the matching agent/inbox/spliced receipt. */
  messageId?: string;
  /** Notifications buffered until the spliced receipt for messageId arrives. */
  pending: Array<{ method: string; params: Record<string, unknown> }>;
  receiptReceived: boolean;
  /** Buffer the complete notification stream until the prompt ACK installs
   *  messageId. A coalesced chunk can otherwise route a new user's events to the
   *  autonomous channel before the ACK continuation has run. Web events are
   *  delivered directly and do not use this boundary. */
  promptAckPending: boolean;
  webRequestId?: string;
  webLifetime?: AbortController;
}

interface AutonomousTurn extends TurnCapture {
  nativeTurn: number;
  followUpId: string;
  ownerTurnId: string;
  startedAtMs: number;
  timer?: NodeJS.Timeout;
  hardTimer?: NodeJS.Timeout;
  /** Absolute cap inherited by every candidate merged into this autonomous chain. */
  hardDeadlineAtMs?: number;
  ended: boolean;
  idleSeen: boolean;
  abandoned: boolean;
  /** A root idle with descendants uses the same native quiescence fence as an
   *  ordinary turn. The capture and usage survive later summary turn starts. */
  quiescenceRequested?: boolean;
  quiescenceCompleted?: boolean;
  /** Previous capture waiting on the same native wait. Merge it only after a
   *  Goal user/message proves this candidate is that chain's continuation. */
  quiescenceParent?: AutonomousTurn;
  /** Until user/message identifies the native turn's owner, keep its events
   *  buffered instead of assigning a queued user's receipt to an older Goal. */
  ownershipResolved: boolean;
  pending: Array<{ method: string; params: Record<string, unknown> }>;
}

interface DshFollowUp {
  content: string;
  turnId: string;
  followUpId: string;
  usage?: DshUsage;
  errorCode?: 'cancelled' | 'execution_failed';
  startedAtMs: number;
  completedAtMs: number;
}

interface DshUsage {
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheCreateTokens: number;
}

const output = new RunnerControlWriter();
const { emitMarker, writeLine, prompt } = createRunnerTerminal(output);

function truncate(text: string, max: number): string {
  return text.length > max ? `${text.slice(0, max)}…` : text;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function parseYamlDocument(input: string): unknown {
  return parseYaml(input);
}

function readJsonRecord(filePath: string): Record<string, unknown> | null {
  try {
    const value = JSON.parse(readFileSync(filePath, 'utf8')) as unknown;
    return isRecord(value) ? value : null;
  } catch {
    return null;
  }
}

function isGeneratedBotmuxProfile(name: string, pkgJson: string, cordisPatchYml: string): boolean {
  if (name !== DEFAULT_DSH_PROFILE) return false;
  const pkg = readJsonRecord(pkgJson);
  if (!pkg || pkg.name !== `dsh-profile-${name}`) return false;
  try {
    const patch = readFileSync(cordisPatchYml, 'utf8');
    return patch.includes('Auto-generated by botmux') && patch.includes('id: sdk-jsonrpc-server');
  } catch {
    return false;
  }
}

function packageJsonPathFor(packageName: string, profileDir: string): string {
  return join(profileDir, 'node_modules', ...packageName.split('/'), 'package.json');
}

function migrateGeneratedBotmuxProfile(name: string, pkgJson: string, cordisPatchYml: string, sdkVersion?: string): boolean {
  if (!isGeneratedBotmuxProfile(name, pkgJson, cordisPatchYml)) return false;
  let changed = false;
  const pkg = readJsonRecord(pkgJson);
  if (pkg) {
    const deps = isRecord(pkg.dependencies) ? { ...pkg.dependencies } : {};
    if (deps[DSH_TOOL_ASK_USER_PACKAGE] === undefined) {
      deps[DSH_TOOL_ASK_USER_PACKAGE] = sdkVersion ?? DSH_TOOL_ASK_USER_DEP;
      pkg.dependencies = deps;
      writeFileSync(pkgJson, JSON.stringify(pkg, null, 2) + '\n', 'utf8');
      changed = true;
    }
  }
  const patch = readFileSync(cordisPatchYml, 'utf8');
  if (!patch.includes('id: tool-ask-user')) {
    const oldSnippet = [
      `- insert:`,
      `    - id: sdk-jsonrpc-server`,
      `      name: '${DSH_SDK_JSONRPC_SERVER_PACKAGE}'`,
    ].join('\n');
    const newSnippet = [
      `- insert:`,
      `    - id: tool-ask-user`,
      `      name: '${DSH_TOOL_ASK_USER_PACKAGE}'`,
      `    - id: sdk-jsonrpc-server`,
      `      name: '${DSH_SDK_JSONRPC_SERVER_PACKAGE}'`,
    ].join('\n');
    if (patch.includes(oldSnippet)) {
      writeFileSync(cordisPatchYml, patch.replace(oldSnippet, newSnippet), 'utf8');
      changed = true;
    }
  }
  return changed;
}

/** Keep the wire checks aligned with the official dsh SDK client. A successful
 *  JSON-RPC envelope with a malformed result is still a protocol failure. */
function parseInitializeResult(result: unknown): { serverInfo: { name: string; version: string } } {
  if (!isRecord(result)
    || !isRecord(result.serverInfo)
    || typeof result.serverInfo.name !== 'string'
    || typeof result.serverInfo.version !== 'string') {
    throw new Error(`dsh protocol error: initialize returned no server identity: ${JSON.stringify(result)}`);
  }
  return { serverInfo: { name: result.serverInfo.name, version: result.serverInfo.version } };
}

function parsePromptMessageId(result: unknown): string {
  if (!isRecord(result) || typeof result.messageId !== 'string') {
    throw new Error(`dsh protocol error: session/prompt returned no message id: ${JSON.stringify(result)}`);
  }
  return result.messageId;
}

function dshHomeDir(): string {
  const configured = process.env.DSH_HOME?.trim();
  return configured ? resolve(configured) : join(homedir(), '.dsh');
}

/** These DSH releases enforce exact runtime peer versions on SDK plugins. */
function detectMatchedSdkVersion(dshBin: string): string | undefined {
  const result = spawnSync(dshBin, ['--version'], { encoding: 'utf8', timeout: 5_000 });
  if (result.status !== 0) return;
  const version = result.stdout.trim();
  if (/^0\.[34]\.\d+(?:-[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/.test(version)) return version;
}

function ensureMatchedSdk(name: string, dir: string, dshBin: string, version: string): void {
  const packages = [DSH_SDK_JSONRPC_SERVER_PACKAGE, DSH_SDK_PROTOCOL_PACKAGE, DSH_TOOL_ASK_USER_PACKAGE];
  const isInstalled = (pkg: string) => readJsonRecord(packageJsonPathFor(pkg, dir))?.version === version;
  const manifest = readJsonRecord(join(dir, 'package.json'));
  const deps = manifest && isRecord(manifest.dependencies) ? manifest.dependencies : {};
  if (packages.every(pkg => deps[pkg] === version && isInstalled(pkg))) return;

  // Update all peers in one pnpm transaction; a bare @next can select a
  // different runtime's SDK. Never proceed to initialize with a partial install.
  const result = spawnSync(dshBin, [
    'plugin', '--profile', name, 'add', '--save-exact',
    ...packages.map(pkg => `${pkg}@${version}`),
  ], { encoding: 'utf8', timeout: 120_000 });
  if (result.status !== 0 || result.error || !packages.every(isInstalled)) {
    const detail = result.stderr?.trim() || result.error?.message || 'installed SDK versions do not match';
    throw new Error(`could not align profile "${name}" SDK plugins with dsh ${version}: ${detail}`);
  }
}

/** Seed a minimal dsh profile under ~/.dsh/profiles/<name> so `dsh --profile <name>`
 *  can start. dsh judges a profile's existence by its package.json (not the
 *  directory or cordis.yml), and non-shipped profiles (only "web" / "headless"
 *  are shipped) are not auto-created by the CLI.
 *
 *  We create a minimal skeleton: package.json (dsh-base bundle + SDK deps),
 *  cordis.yml (empty), and cordis.patch.yml (disable Web GUI + insert the
 *  JSON-RPC server). For the default botmux profile only, also install and
 *  insert the model-facing ask_user_question tool, since that is the profile
 *  where botmux auto-injects its question bridge. dsh-base already provides
 *  agent, llm, bash, fs, sessions, sandbox, subagent, subprocess, and 50+ other
 *  plugins — they must NOT be restated here. Community plugins (traex-bridge,
 *  openviking, genui, etc.) are added by the user with
 *  `dsh plugin --profile <name> add <pkg>`.
 *
 *  After writing the skeleton we call `dsh plugin --profile <name> add` to
 *  install the dependencies into node_modules — without this, dsh can't load
 *  the profile. Botmux-owned profiles on DSH 0.3/0.4 pin these plugins to the
 *  selected runtime version; custom profiles manage their own compatibility. */
function ensureProfileDir(name: string, dshBin: string): string {
  const dir = join(dshHomeDir(), 'profiles', name);
  mkdirSync(dir, { recursive: true });

  const pkgJson = join(dir, 'package.json');
  // DSH >= 0.2 ships an SDK bundle. Its modules are provided by the installed
  // runtime, not profile/node_modules. Do not install legacy @next plugins or
  // rewrite a user-owned SDK composition just because that directory is absent.
  const existing = readJsonRecord(pkgJson);
  const dshConfig = existing && isRecord(existing.dsh) ? existing.dsh : undefined;
  const profileConfig = dshConfig && isRecord(dshConfig.profile) ? dshConfig.profile : undefined;
  if (Array.isArray(profileConfig?.bundles) && profileConfig.bundles.includes('@deepseek-ai/dsh-sdk-app')) return dir;
  if (name !== DEFAULT_DSH_PROFILE) return seedProfileDir(name, dir, dshBin);
  // Multiple runner workers share this profile and its pnpm lockfile.
  return withFileLockSync(pkgJson, () => seedProfileDir(name, dir, dshBin), { maxWaitMs: 130_000 });
}

function seedProfileDir(name: string, dir: string, dshBin: string): string {
  const pkgJson = join(dir, 'package.json');
  const cordisPatchYml = join(dir, 'cordis.patch.yml');
  const isNewSkeleton = !existsSync(pkgJson);
  const managesAskTool = name === DEFAULT_DSH_PROFILE;
  const sdkVersion = managesAskTool && (isNewSkeleton || isGeneratedBotmuxProfile(name, pkgJson, cordisPatchYml))
    ? detectMatchedSdkVersion(dshBin) : undefined;
  if (isNewSkeleton) {
    const dependencies: Record<string, string> = {
      [DSH_SDK_JSONRPC_SERVER_PACKAGE]: sdkVersion ?? DSH_SDK_JSONRPC_SERVER_DEP,
      // dsh-sdk-protocol is a peer dep of sdk-jsonrpc-server; pnpm does not
      // auto-install peer deps, so we declare it explicitly.
      [DSH_SDK_PROTOCOL_PACKAGE]: sdkVersion ?? DSH_SDK_JSONRPC_SERVER_DEP,
    };
    if (managesAskTool) dependencies[DSH_TOOL_ASK_USER_PACKAGE] = sdkVersion ?? DSH_TOOL_ASK_USER_DEP;
    const pkg = {
      name: `dsh-profile-${name}`,
      private: true,
      dependencies,
      dsh: { profile: { bundles: ['@deepseek-ai/dsh-base'] } },
    };
    writeFileSync(pkgJson, JSON.stringify(pkg, null, 2) + '\n', 'utf8');
  }

  const cordisYml = join(dir, 'cordis.yml');
  if (!existsSync(cordisYml)) {
    writeFileSync(cordisYml, '# dsh profile root — edit cordis.patch.yml, not this file.\n[]\n', 'utf8');
  }

  if (!existsSync(cordisPatchYml)) {
    // Minimal headless SDK profile. dsh-base provides the full plugin tree
    // (agent, llm-deepseek, llm-pi-ai, tool-bash, tool-fs, sessions, sandbox,
    // subagent, subprocess, session-checkpoints, etc.). This layer only:
    //   1. Disables Web GUI plugins (they block loader.await() in headless mode)
    //   2. Inserts the ask_user_question tool and SDK JSON-RPC server
    //      (the server is not in dsh-base and has no dsh.bundle).
    // Community plugins are added by the user with `dsh plugin add`.
    const insertRows = [
      ...(managesAskTool ? [
        `    - id: tool-ask-user`,
        `      name: '${DSH_TOOL_ASK_USER_PACKAGE}'`,
      ] : []),
      `    - id: sdk-jsonrpc-server`,
      `      name: '${DSH_SDK_JSONRPC_SERVER_PACKAGE}'`,
    ];
    const patch = [
      `# DSH profile: ${name} (headless JSON-RPC server)`,
      `# Auto-generated by botmux. dsh-base provides the full plugin tree;`,
      `# this layer only disables the Web GUI and inserts the SDK server.`,
      `# Add community plugins with: dsh plugin --profile ${name} add <pkg>`,
      ``,
      `- id: hmr`,
      `  disabled: true`,
      `- id: web`,
      `  disabled: true`,
      `- id: web-search-deepseek`,
      `  disabled: true`,
      `- id: tool-web`,
      `  disabled: true`,
      ``,
      `- insert:`,
      ...insertRows,
      ``,
    ].join('\n');
    writeFileSync(cordisPatchYml, patch, 'utf8');
  }

  migrateGeneratedBotmuxProfile(name, pkgJson, cordisPatchYml, sdkVersion);
  if (sdkVersion) {
    ensureMatchedSdk(name, dir, dshBin, sdkVersion);
    return dir;
  }
  const managesGeneratedAskTool = isGeneratedBotmuxProfile(name, pkgJson, cordisPatchYml);

  // Install profile dependencies. Keyed on installed package presence, not just
  // node_modules existence — old generated profiles may already have node_modules
  // from the SDK server but lack the later ask_user_question tool. We warn but
  // don't throw here: the runner is a subprocess, and the dsh binary will fail
  // with a clear "Cannot find package" error if installation did not complete.
  const nodeModules = join(dir, 'node_modules');
  const missingNodeModules = !existsSync(nodeModules);
  const missingSdkServer = !existsSync(packageJsonPathFor(DSH_SDK_JSONRPC_SERVER_PACKAGE, dir));
  const missingAskTool = managesGeneratedAskTool && !existsSync(packageJsonPathFor(DSH_TOOL_ASK_USER_PACKAGE, dir));
  const packagesToInstall = [
    ...(missingNodeModules || missingSdkServer ? [`${DSH_SDK_JSONRPC_SERVER_PACKAGE}@next`] : []),
    ...(missingAskTool ? [`${DSH_TOOL_ASK_USER_PACKAGE}@${DSH_TOOL_ASK_USER_DEP}`] : []),
  ];
  if (packagesToInstall.length > 0) {
    const result = spawnSync(dshBin, [
      'plugin', '--profile', name, 'add',
      ...packagesToInstall,
    ], {
      stdio: 'pipe',
      timeout: 120_000,
    });
    if (result.status !== 0 || result.error) {
      const stderr = result.stderr?.toString().trim() || '';
      process.stderr.write(`[botmux:dsh] install deps failed for profile "${name}" (exit ${result.status ?? 'error'}): ${stderr || result.error?.message || 'unknown error'}\n`);
      // Don't throw — the runner is a subprocess. The dsh binary will fail
      // to start with a clear "Cannot find package" error, and the worker
      // will surface that to the user.
    }
  }

  return dir;
}

/** Load credential references from ~/.dsh/.credentials.yaml as an env map.
 *  Current DSH writes `{ version: 1, refs: { KEY: value } }`; retain support
 *  for the pre-release flat `KEY: value` layout used by older installations.
 *  Missing file → empty (the runtime then falls back to ambient environment). */
function loadCredentials(): Record<string, string> {
  const credPath = join(dshHomeDir(), '.credentials.yaml');
  if (!existsSync(credPath)) return {};
  const parsed = parseYamlDocument(readFileSync(credPath, 'utf8')) as unknown;
  const source = isRecord(parsed) && parsed.version === 1 && isRecord(parsed.refs)
    ? parsed.refs
    : parsed;
  const out: Record<string, string> = {};
  if (isRecord(source)) {
    for (const [k, v] of Object.entries(source)) {
      if (typeof v === 'string' && v.length > 0) out[k] = v;
    }
  }
  return out;
}

/** Map dsh's per-model-call usage onto botmux's four-bucket final usage.
 *  dsh reports cacheWriteTokens where botmux says cacheCreateTokens. The
 *  worker drops the whole usage unless every bucket is a non-negative
 *  integer, so missing buckets default to 0. */
function normalizeUsage(raw: unknown): DshUsage | undefined {
  if (!raw || typeof raw !== 'object') return undefined;
  const r = raw as Record<string, unknown>;
  const num = (v: unknown): number | undefined =>
    typeof v === 'number' && Number.isInteger(v) && v >= 0 ? v : undefined;
  const inputTokens = num(r.inputTokens);
  const outputTokens = num(r.outputTokens);
  if (inputTokens === undefined || outputTokens === undefined) return undefined;
  return {
    inputTokens,
    outputTokens,
    cacheReadTokens: num(r.cacheReadTokens) ?? 0,
    cacheCreateTokens: num(r.cacheWriteTokens) ?? 0,
  };
}

/** Accumulate per-step usage into a turn total (dsh meters each model call,
 *  not the whole turn). */
function addUsage(a: DshUsage, b: DshUsage): DshUsage {
  return {
    inputTokens: a.inputTokens + b.inputTokens,
    outputTokens: a.outputTokens + b.outputTokens,
    cacheReadTokens: a.cacheReadTokens + b.cacheReadTokens,
    cacheCreateTokens: a.cacheCreateTokens + b.cacheCreateTokens,
  };
}

class DshRpcError extends Error {
  constructor(readonly rpcCode: unknown, readonly rpcMessage: string) {
    super(`dsh error: ${rpcMessage}`);
  }
}

/** Minimal JSON-RPC client for the DSH SDK's stdio transport. */
class DshJsonRpcClient {
  private child?: ChildProcessWithoutNullStreams;
  private attestationFd?: number;
  private readonly rpc = new JsonRpcStdioCore({
    mapRpcError: (_method, error) => new DshRpcError(
      error.code, typeof error.message === 'string' ? error.message : JSON.stringify(error),
    ),
    onMessage: msg => {
      if (msg.method) this.onNotification?.(msg.method, msg.params);
    },
    onInvalidLine: line => output.error(`[dsh] non-JSON stdout line: ${truncate(line, 200)}`),
  });
  private exited = false;
  onNotification?: (method: string, params: unknown) => void;
  onExit?: (code: number | null, signal: string | null) => void;

  constructor(
    private readonly dshBin: string,
    private readonly launchArgs: string[],
    private readonly env: NodeJS.ProcessEnv,
    private readonly cwd: string,
  ) {}

  start(): void {
    this.attestationFd = createDshProcessAttestationFd();
    if (process.platform === 'linux' && this.attestationFd === undefined) {
      output.error('[dsh] engine attestation unavailable; continuing without an engine root\n');
    }
    try {
      this.child = spawn(this.dshBin, this.launchArgs, {
        env: this.env,
        cwd: this.cwd,
        stdio: ['pipe', 'pipe', 'pipe', this.attestationFd ?? 'ignore'],
      }) as ChildProcessWithoutNullStreams;
    } catch (error) {
      this.closeAttestationFd();
      throw error;
    }
    this.child.stdout.setEncoding('utf8');
    this.child.stdout.on('data', chunk => this.rpc.push(String(chunk)));
    this.child.stderr.setEncoding('utf8');
    this.child.stderr.on('data', chunk => output.error(`[dsh] ${String(chunk)}`));
    this.child.on('error', err => {
      this.closeAttestationFd();
      this.rpc.failAll(err);
    });
    this.child.on('exit', (code, signal) => {
      this.exited = true;
      this.closeAttestationFd();
      this.rpc.failAll(new Error(`dsh process exited (code=${code}, signal=${signal})`));
      this.onExit?.(code, signal);
    });
  }

  private closeAttestationFd(): void {
    if (this.attestationFd === undefined) return;
    closeSync(this.attestationFd);
    this.attestationFd = undefined;
  }

  request<T>(method: string, params: unknown, timeoutMs?: number): Promise<T> {
    const writer = this.child?.stdin;
    if (!writer || this.exited) {
      return Promise.reject(new Error('dsh child is not running'));
    }
    const id = this.rpc.nextId();
    const payload = JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n';
    const response = this.rpc.track<T>(id, method, {
      timeoutMs,
      onTimeout: (m, ms) => new Error(`dsh request '${m}' timed out after ${ms}ms`),
    });
    try {
      writer.write(payload);
    } catch (err) {
      this.rpc.abort(id, err as Error);
    }
    return response;
  }

  kill(): void {
    try { this.child?.kill('SIGTERM'); } catch { /* already gone */ }
  }

  /** Best-effort shutdown: ask nicely, then kill after the grace period. */
  async shutdown(): Promise<void> {
    if (!this.child || this.exited) return;
    try {
      await this.request('shutdown', {}, SHUTDOWN_GRACE_MS);
    } catch { /* runtime may exit on its own; SIGTERM below is the backstop */ }
    this.kill();
  }
}

// ---------------------------------------------------------------------------
// Runner state
// ---------------------------------------------------------------------------

let args: Args;
try {
  args = parseArgs(process.argv.slice(2));
} catch (err) {
  output.error(`${errorMessage(err)}\n`);
  process.exit(2);
}

const cwd = args.cwd ? resolve(args.cwd) : process.cwd();
// Derive the first native identity from the existing Botmux session UUID. This
// also closes the crash window between native creation and daemon persistence
// of the `thread` marker. Never guess the most recent session in a shared cwd.
const dshSessionId = args.resume && args.resumeSessionId
  ? args.resumeSessionId : `session-${args.sessionId}`;
let client: DshJsonRpcClient;
let webSession: DshWebSession | undefined;
let activeTurn: PendingTurn | undefined;
let autonomousTurn: AutonomousTurn | undefined;
/** The live session/wait operation and the capture currently owning it. The
 *  capture can move to a proven Goal summary without losing the RPC boundary. */
let autonomousQuiescence: { turn: AutonomousTurn } | undefined;
let continuationOwner: { turnId: string } | undefined;
const autonomousOutbox: DshFollowUp[] = [];
/** Original Botmux turns whose first final is already on the wire. Autonomous
 *  Goal output may legitimately target an older turn after newer prompts settle. */
const finalEmittedTurnIds = new Set<string>();
const goalOwners = new Map<string, string>();
let autonomousStatePath: string | undefined;
const activeSubagentIds = new Set<string>();
let highestNativeTurn = 0;
let shuttingDown = false;
let firstTurn = true;
// The native session id is published once per runner process, independent of
// whether the first preamble-bearing turn actually reached the model. The latch
// is committed only AFTER both side effects succeed, so a failed marker write
// or emit does not permanently swallow the thread on a later turn.
let nativeThreadPublished = false;
function publishNativeThread(): void {
  if (nativeThreadPublished) return;
  recordNativeSessionMayExist();
  emitMarker('thread', { threadId: dshSessionId });
  nativeThreadPublished = true;
}
// Durable evidence that the first preamble-bearing prompt was accepted by DSH
// (a persistent user/message). It lives in the stable botmux session dir so a
// resumed runner does not drop the identity preamble when the original first
// turn was only queued and then canceled.
let firstTurnAcceptedMarkerPath: string | undefined;
const FIRST_TURN_ACCEPTED_MARKER = '.botmux-first-turn-accepted';
function markFirstTurnAccepted(): void {
  if (!firstTurnAcceptedMarkerPath) return;
  try {
    atomicWriteFileSync(firstTurnAcceptedMarkerPath, 'first-turn-accepted-v1\n',
      { mode: 0o600, durable: true, followTargetSymlink: false });
  } catch {
    // Best-effort: keeping firstTurn true on this process is the safe fallback
    // (the next turn resends the preamble).
  }
}
function readFirstTurnAccepted(): boolean {
  if (!firstTurnAcceptedMarkerPath) return false;
  try {
    return existsSync(firstTurnAcceptedMarkerPath);
  } catch {
    return false;
  }
}
let unstartedMarker: string | undefined;
const UNSTARTED_MARKER = '.botmux-before-first-prompt';
const UNSTARTED_STATE = 'before-first-prompt-v1\n';
const ATTEMPTED_STATE = 'first-prompt-attempted-v1\n';

function hasUnstartedMarker(path: string): boolean {
  const stat = lstatSync(path, { throwIfNoEntry: false });
  return stat?.isFile() === true && stat.size === UNSTARTED_STATE.length
    && readFileSync(path, 'utf8') === UNSTARTED_STATE;
}

function recordNativeSessionMayExist(): void {
  if (!unstartedMarker) return;
  atomicWriteFileSync(unstartedMarker, ATTEMPTED_STATE, {
    mode: 0o600, durable: true, followTargetSymlink: false,
  });
  unstartedMarker = undefined;
}

function persistAutonomousState(): void {
  if (!autonomousStatePath) return;
  try {
    atomicWriteFileSync(autonomousStatePath, JSON.stringify({
      version: 1,
      goalOwners: Object.fromEntries([...goalOwners.entries()].sort(([a], [b]) => a.localeCompare(b))),
      finalEmittedTurnIds: [...finalEmittedTurnIds].sort(),
    }), { mode: 0o600, durable: true, followTargetSymlink: false });
  } catch (error) {
    // A later resume must fail closed for unknown owners; never turn a transient
    // persistence failure into a reply anchored to the wrong user message.
    output.error(`[dsh] could not persist autonomous ownership state: ${errorMessage(error)}\n`);
  }
}

function restoreAutonomousState(path: string): void {
  autonomousStatePath = path;
  const state = readJsonRecord(path);
  if (!state || state.version !== 1) {
    if (existsSync(path)) output.error('[dsh] autonomous ownership state is unreadable; unknown Goals stay unassigned\n');
    return;
  }
  const owners = state.goalOwners;
  if (isRecord(owners)) {
    for (const [goalId, turnId] of Object.entries(owners)) {
      if (goalId && typeof turnId === 'string' && turnId) goalOwners.set(goalId, turnId);
    }
  }
  const finals = state.finalEmittedTurnIds;
  if (Array.isArray(finals)) {
    for (const turnId of finals) if (typeof turnId === 'string' && turnId) finalEmittedTurnIds.add(turnId);
  }
}

type DshTestRpcOperation = () => Promise<unknown>;
type DshQueuedInput = {
  content: string;
  turnId?: string;
  requestId?: string;
  startPromptAck?: (operation: DshTestRpcOperation) => Promise<unknown>;
};

const queue: DshQueuedInput[] = [];
let inputBuffer = '';
let processing = false;
let dshTestRpcChain: Promise<void> = Promise.resolve();

/** Reserve the prompt's JSON-RPC position when its input frame arrives, before
 * runTurn gets any opportunity to await. A later checkpoint therefore cannot
 * overtake even a delayed pre-write stage. Production needs no reservation. */
function reserveDshTestPromptAck(): DshQueuedInput['startPromptAck'] {
  if (process.env[DSH_TEST_READY_FLUSH_BARRIER_ENV] !== '1') return undefined;
  let provide!: (operation: DshTestRpcOperation) => void;
  const pendingOperation = new Promise<DshTestRpcOperation>(resolve => { provide = resolve; });
  const result = dshTestRpcChain.then(() => pendingOperation).then(operation => operation());
  dshTestRpcChain = result.then(() => undefined, () => undefined);
  return operation => {
    provide(operation);
    return result;
  };
}

function enqueueDshTestRpcOperation(operation: DshTestRpcOperation): Promise<unknown> {
  if (process.env[DSH_TEST_READY_FLUSH_BARRIER_ENV] !== '1') return operation();
  const result = dshTestRpcChain.then(operation, operation);
  dshTestRpcChain = result.then(() => undefined, () => undefined);
  return result;
}

function buildPreamble(): string {
  if (args.nativeGateway) return buildNativeGatewayPreamble();
  const name = args.botName?.trim() || 'bot';
  const locale = args.locale?.trim() || 'zh';
  const i18nLocale = locale === 'en' ? 'en' : 'zh';
  return [
    '<botmux_identity>',
    `你是飞书群机器人「${name}」，通过 deepseek-harness 运行。`,
    '- 你的最终回复文本会被自动捕获并发送到群里，不要执行 botmux send 或任何发消息命令。',
    '- 每轮任务结束时必须给出最终回复，明确成功、失败或待确认；部署成功必须有实际观测依据，未经核实不得宣称成功。',
    `- ${t('ai.followup.feishu_safe_emphasis', undefined, i18nLocale)}`,
    // #4068: the conditional no_local_addresses preamble line was removed with
    // the prompt rule; address safety is enforced by deterministic sanitization.
    `- 工作目录：${cwd}。语言：${locale}。`,
    ...(() => {
      const prompt = args.webGateway ? undefined : larkToolPromptFromEnv(locale);
      return prompt ? [`- ${prompt}`] : [];
    })(),
    '</botmux_identity>',
    '',
  ].join('\n');
}

/**
 * First-turn preamble in a native IM gateway's core. The channel gateway posts
 * the final reply into the chat the turn came from; `botmux send` follows the
 * turn's <botmux_task> (as <botmux_http_response_mode> says). No Feishu/Lark
 * identity or tools there (an apiOnly bot gets no lark-cli binding), and the
 * name is a configured display name or nothing (runnerIdentityArgs).
 */
function buildNativeGatewayPreamble(): string {
  const name = args.botName?.trim();
  const locale = args.locale?.trim() || 'zh';
  return [
    '<botmux_identity>',
    name ? `你是「${name}」，通过 botmux 运行在 deepseek-harness 上。` : '你通过 botmux 运行在 deepseek-harness 上。',
    '- 你的最终回复文本会由通道网关发到当前聊天，聊天里的人会看到它；只输出最终回答。',
    '- 不要自己发送消息：只有本轮 `<botmux_task>` 明确给出了发送方式时，才严格按它发送，不使用其它形式的 `botmux send`。',
    '- 每轮任务结束时必须给出最终回复，明确成功、失败或待确认；部署成功必须有实际观测依据，未经核实不得宣称成功。',
    `- 工作目录：${cwd}。语言：${locale}。`,
    '</botmux_identity>',
    '',
  ].join('\n');
}

/** Whether a session event is the durable enqueue receipt for `messageId`
 *  (same correlation as the official SDK client's isInboxReceipt). */
function isInboxReceipt(event: unknown, messageId: string): boolean {
  if (!event || typeof event !== 'object') return false;
  const ev = event as { type?: string; data?: { inserted?: unknown } };
  if (ev.type !== 'agent/inbox/spliced' || !ev.data || !Array.isArray(ev.data.inserted)) return false;
  return ev.data.inserted.some(m =>
    m && typeof m === 'object' && (m as { id?: unknown }).id === messageId);
}

/** Claim the turn's receipt boundary: once messageId is known, scan buffered
 *  notifications for its agent/inbox/spliced and replay only what follows.
 *  Notifications before the receipt belong to a previous turn and are dropped. */
function tryClaimReceipt(turn: PendingTurn): void {
  if (turn.receiptReceived || !turn.messageId) return;
  const idx = turn.pending.findIndex(item =>
    item.method === 'session.event' && isInboxReceipt(item.params.event, turn.messageId!));
  if (idx < 0) return;
  turn.receiptReceived = true;
  const queued = turn.pending.splice(idx + 1);
  turn.pending.length = 0;
  // Replay through the full router: a buffered old Goal continuation can precede
  // this prompt's own user/message in the same ACK-coalesced chunk.
  for (const item of queued) handleNotification(item.method, item.params);
}

function handleSessionEvent(turn: TurnCapture, event: unknown, emitCot = true): void {
  if (!event || typeof event !== 'object') return;
  const ev = event as { type?: string; data?: Record<string, unknown> };
  switch (ev.type) {
    case 'tool/call': {
      const name = String(ev.data?.name ?? 'tool');
      const callId = String(ev.data?.callId ?? '');
      if (callId) turn.toolNames.set(callId, name);
      const argsText = typeof ev.data?.arguments === 'string' ? ev.data.arguments : '';
      writeLine(`🔧 ${name} ${truncate(argsText, 200)}`);
      const entry = emitCot ? cotEntryFromToolCall(ev.data) : undefined;
      if (entry) emitMarker('cot', { entries: [entry] });
      break;
    }
    case 'tool/result': {
      const message = ev.data?.message as { source?: { callId?: string }; content?: Array<{ isError?: boolean }> } | undefined;
      const callId = String(message?.source?.callId ?? '');
      const name = turn.toolNames.get(callId) ?? 'tool';
      const isError = Array.isArray(message?.content) && message.content.some(c => c?.isError === true);
      writeLine(`${isError ? '✗' : '✓'} ${name}`);
      const entry = emitCot ? cotEntryFromToolResult(ev.data) : undefined;
      if (entry) emitMarker('cot', { entries: [entry] });
      break;
    }
    case 'turn/end': {
      const reason = ev.data?.reason as { kind?: string; error?: { message?: string } } | undefined;
      if (reason?.kind === 'error') {
        turn.turnError = reason.error?.message || `turn failed (${reason.kind})`;
      }
      break;
    }
    case 'assistant/message': {
      const message = ev.data?.message as { content?: Array<{ type?: string; text?: string }> } | undefined;
      const blocks = message?.content;
      if (Array.isArray(blocks)) {
        // dsh emits one assistant/message per step. The turn's final response
        // is the LAST assistant message's text (same semantics as the SDK's
        // finalResponse): replace, don't append, so intermediate step chatter
        // never leaks into the reply. Multiple text blocks in one message
        // concatenate with no separator (official SDK behavior).
        const parts = blocks
          .filter((b): b is { type: 'text'; text: string } => b?.type === 'text' && typeof b.text === 'string')
          .map(b => b.text);
        turn.textBuffer = parts.join('');
      }
      // usage is per model call; accumulate across steps for a turn total.
      const usage = normalizeUsage(ev.data?.usage);
      if (usage) turn.usage = turn.usage ? addUsage(turn.usage, usage) : usage;
      if (emitCot) {
        for (const entry of cotEntriesFromAssistantMessage(ev.data?.message)) {
          emitMarker('cot', { entries: [entry] });
        }
      }
      break;
    }
    default:
      break;
  }
}

function settleActiveTurn(turn: PendingTurn): void {
  if (activeTurn !== turn) return;
  activeTurn = undefined;
  clearTimeout(turn.timer);
  clearTimeout(turn.hardTimer);
  activeSubagentIds.clear();
  if (!webSession && turn.turnId) continuationOwner = { turnId: turn.turnId };
  turn.resolve();
}

function rejectActiveTurn(turn: PendingTurn, error: Error): void {
  if (activeTurn !== turn) return;
  activeTurn = undefined;
  clearTimeout(turn.timer);
  clearTimeout(turn.hardTimer);
  activeSubagentIds.clear();
  continuationOwner = undefined;
  turn.webLifetime?.abort(error);
  turn.reject(error);
}

/** A root idle with live descendants is DSH's yield boundary, not the end of
 *  the user-visible task. The native wait joins the whole managed tree and any
 *  root turns started by child results. It is also the lost-notification fence:
 *  a missing subagent.finished cannot leave our local id set stuck forever. */
function waitForNativeQuiescence(turn: PendingTurn): void {
  if (turn.quiescenceRequested || webSession) return;
  turn.quiescenceRequested = true;
  refreshTurnIdleWatchdog(turn);
  void client.request<unknown>('session/wait', { sessionId: dshSessionId }).then(() => {
    settleActiveTurn(turn);
  }, (error: unknown) => {
    if (activeTurn !== turn) return;
    // Older JSON-RPC servers have no session/wait. Settle this native turn and
    // let the autonomous-turn bridge below carry later root turns instead of
    // breaking existing installations with a new mandatory RPC.
    if (error instanceof DshRpcError && error.rpcCode === -32601) {
      settleActiveTurn(turn);
      return;
    }
    rejectActiveTurn(turn, error instanceof Error ? error : new Error(String(error)));
  });
}

function rememberGoalCreation(event: unknown, ownerTurnId: string): void {
  if (!event || typeof event !== 'object') return;
  const ev = event as { type?: unknown; data?: { operation?: unknown; goal?: { id?: unknown } } };
  if (ev.type !== 'goal/change' || ev.data?.operation !== 'create') return;
  const goalId = ev.data.goal?.id;
  if (typeof goalId === 'string' && goalId.length > 0) {
    goalOwners.set(goalId, ownerTurnId);
    persistAutonomousState();
  }
}

function processTurnNotification(turn: PendingTurn, method: string, p: Record<string, unknown>): void {
  if (method === 'session.event') {
    const event = p.event as { type?: unknown; seq?: unknown; data?: Record<string, unknown> } | undefined;
    const type = event?.type;
    const nativeTurn = event?.data?.turn;
    if (typeof nativeTurn === 'number' && Number.isSafeInteger(nativeTurn) && nativeTurn > 0) {
      highestNativeTurn = Math.max(highestNativeTurn, nativeTurn);
      if (type === 'turn/start') {
        if (turn.nativeTurn !== undefined && nativeTurn <= turn.nativeTurn) return;
        turn.nativeTurn = nativeTurn;
        turn.textBuffer = '';
        turn.nativeTurnEnded = false;
      } else {
        if (turn.nativeTurn !== undefined && nativeTurn !== turn.nativeTurn) return;
        if (turn.nativeTurnEnded) return;
      }
    }
    if (type === 'tool/call' || type === 'tool/result' || type === 'assistant/message') {
      refreshTurnIdleWatchdog(turn);
    }
    if (turn.turnId) rememberGoalCreation(p.event, turn.turnId);
    handleSessionEvent(turn, p.event);
    if (type === 'turn/end') turn.nativeTurnEnded = true;
    return;
  }
  if (method === 'session.status' && p.status === 'idle' && activeTurn === turn) {
    // A queued user's receipt does not make an older native turn's idle its
    // own. Wait for user/message to bind this prompt to a native turn first.
    if (turn.nativeTurn === undefined && continuationOwner) return;
    if (!turn.webRequestId && turn.nativeTurn !== undefined && turn.nativeTurnEnded !== true) return;
    if (turn.webRequestId) {
      if (p.reason === 'canceled' || p.reason === 'aborted') {
        turn.failureCode = 'cancelled';
        turn.turnError = '本轮已在 DeepSeek Harness Web 取消。';
      } else if (p.reason === 'error' || p.reason === 'interrupted' || p.reason === 'blocked') {
        turn.failureCode = 'execution_failed';
        turn.turnError ??= `DSH Web 未完成本轮（${p.reason}）。`;
      }
    } else if (activeSubagentIds.size > 0 || turn.quiescenceRequested) {
      waitForNativeQuiescence(turn);
      return;
    }
    settleActiveTurn(turn);
  }
}

function clearAutonomousWatchdog(turn: AutonomousTurn): void {
  clearTimeout(turn.timer);
  clearTimeout(turn.hardTimer);
  turn.timer = undefined;
  turn.hardTimer = undefined;
}

function timeoutAutonomous(turn: AutonomousTurn, timeoutMs: number, hardLimit: boolean): void {
  if ((autonomousTurn !== turn && autonomousQuiescence?.turn !== turn) || shuttingDown) return;
  clearAutonomousWatchdog(turn);
  if (autonomousTurn === turn) autonomousTurn = undefined;
  if (autonomousQuiescence?.turn === turn) autonomousQuiescence = undefined;
  autonomousOutbox.length = 0;
  continuationOwner = undefined;
  activeSubagentIds.clear();
  shuttingDown = true;
  const suffix = hardLimit ? ' (hard limit)' : '';
  output.error(`[dsh] autonomous continuation timed out after ${timeoutMs}ms${suffix}; restarting runner\n`);
  client.kill();
  setTimeout(() => process.exit(1), 100);
}

function armAutonomousHardTimeout(turn: AutonomousTurn): void {
  if (args.turnTimeoutMs === undefined) return;
  const timeoutMs = Math.min(MAX_TURN_TIMEOUT_MS, args.turnTimeoutMs * MAX_TURN_DURATION_MULTIPLIER);
  turn.hardDeadlineAtMs ??= Date.now() + timeoutMs;
  clearTimeout(turn.hardTimer);
  // Re-arm from the inherited absolute deadline; merging native turns never
  // gives a chatty autonomous chain a fresh total-duration budget.
  const remainingMs = Math.max(0, turn.hardDeadlineAtMs - Date.now());
  turn.hardTimer = setTimeout(() => timeoutAutonomous(turn, timeoutMs, true), remainingMs);
}

function refreshAutonomousIdleWatchdog(turn: AutonomousTurn): void {
  if ((autonomousTurn !== turn && autonomousQuiescence?.turn !== turn) || args.turnTimeoutMs === undefined) return;
  clearTimeout(turn.timer);
  const timeoutMs = args.turnTimeoutMs;
  const timer = setTimeout(() => {
    if (turn.timer === timer) timeoutAutonomous(turn, timeoutMs, false);
  }, timeoutMs);
  turn.timer = timer;
}

function flushAutonomousOutbox(): void {
  if (autonomousTurn) return;
  while (autonomousOutbox.length > 0) {
    const followUp = autonomousOutbox[0];
    // Preserve native order, but do not discard an older Goal merely because a
    // newer user prompt has become the current continuationOwner.
    if (!finalEmittedTurnIds.has(followUp.turnId)) {
      if (args.resume && activeTurn?.turnId !== followUp.turnId) {
        // The original final may have reached IM before a crash without its
        // second persistence update. Never misdeliver or block other owners:
        // make the unrecoverable loss explicit and keep draining the queue.
        autonomousOutbox.shift();
        output.error(`[dsh] dropped autonomous continuation ${followUp.followUpId}: original final proof unavailable after resume\n`);
        continue;
      }
      break;
    }
    autonomousOutbox.shift();
    emitMarker('follow_up', followUp);
  }
  void drainQueue();
}

function waitForAutonomousQuiescence(turn: AutonomousTurn): void {
  if (turn.quiescenceRequested) return;
  turn.quiescenceRequested = true;
  const wait = { turn };
  autonomousQuiescence = wait;
  refreshAutonomousIdleWatchdog(turn);
  void client.request<unknown>('session/wait', { sessionId: dshSessionId }).then(() => {
    if (autonomousQuiescence !== wait) return;
    wait.turn.quiescenceCompleted = true;
    maybeFinishAutonomous(wait.turn);
  }, (error: unknown) => {
    if (autonomousQuiescence !== wait) return;
    const current = wait.turn;
    if (error instanceof DshRpcError && error.rpcCode === -32601) {
      // Legacy servers retain the old transitional + summary follow-up behavior.
      current.quiescenceCompleted = true;
      maybeFinishAutonomous(current);
      return;
    }
    current.failureCode = 'execution_failed';
    current.turnError = error instanceof Error ? error.message : String(error);
    current.quiescenceCompleted = true;
    maybeFinishAutonomous(current);
  });
}

function maybeFinishAutonomous(turn: AutonomousTurn): void {
  const current = autonomousTurn === turn;
  const waiting = autonomousQuiescence?.turn === turn;
  if ((!current && !waiting) || !turn.ended || !turn.idleSeen) return;
  if (!turn.abandoned && !turn.quiescenceCompleted
    && (activeSubagentIds.size > 0 || turn.quiescenceRequested)) {
    // Once requested, later summary idles still wait for the RPC response; an
    // observed child finish is not itself proof that the whole tree is quiet.
    if (current) waitForAutonomousQuiescence(turn);
    return;
  }
  if (current) autonomousTurn = undefined;
  if (waiting) autonomousQuiescence = undefined;
  clearAutonomousWatchdog(turn);
  if (!activeTurn && !autonomousTurn) activeSubagentIds.clear();
  if (!turn.abandoned && turn.ownerTurnId) {
    const completedAtMs = Date.now();
    const content = turn.failureCode && turn.turnError
      ? turn.turnError
      : turn.textBuffer.trim() ? turn.textBuffer
        : turn.turnError ? `dsh 执行出错：${turn.turnError}` : '';
    if (content.trim()) {
      autonomousOutbox.push({
        content,
        turnId: turn.ownerTurnId,
        followUpId: turn.followUpId,
        ...(turn.failureCode ? { errorCode: turn.failureCode } : {}),
        ...(turn.usage ? { usage: turn.usage } : {}),
        startedAtMs: turn.startedAtMs,
        completedAtMs,
      });
    }
  } else if (!turn.abandoned) {
    output.error(`[dsh] ignored autonomous continuation ${turn.nativeTurn}: original owner is unavailable\n`);
  }
  flushAutonomousOutbox();
}

function mergeAutonomousQuiescenceParent(turn: AutonomousTurn): void {
  const parent = turn.quiescenceParent;
  if (!parent) return;
  turn.quiescenceParent = undefined;
  if (autonomousQuiescence?.turn !== parent) {
    // The older wait already settled independently. Keep this native turn as a
    // new effect rather than duplicating the older follow-up identity.
    turn.followUpId = `${dshSessionId}:${turn.nativeTurn}`;
    return;
  }
  turn.usage = parent.usage
    ? turn.usage ? addUsage(parent.usage, turn.usage) : parent.usage
    : turn.usage;
  for (const [callId, name] of parent.toolNames) {
    if (!turn.toolNames.has(callId)) turn.toolNames.set(callId, name);
  }
  turn.turnError ??= parent.turnError;
  turn.failureCode ??= parent.failureCode;
  turn.startedAtMs = parent.startedAtMs;
  turn.followUpId = parent.followUpId;
  turn.ownerTurnId = parent.ownerTurnId;
  turn.quiescenceRequested = true;
  turn.quiescenceCompleted = parent.quiescenceCompleted;
  turn.hardDeadlineAtMs = parent.hardDeadlineAtMs;
  armAutonomousHardTimeout(turn);
  autonomousQuiescence.turn = turn;
  clearAutonomousWatchdog(parent);
}

function resolveAutonomousCandidate(turn: AutonomousTurn): void {
  if (turn.ownershipResolved) return;
  turn.ownershipResolved = true;
  const pending = turn.pending.splice(0);
  for (const item of pending) processAutonomousNotification(item.method, item.params);
}

function claimAutonomousForActiveTurn(autonomous: AutonomousTurn, turn: PendingTurn, messageId: string): void {
  if (autonomousTurn !== autonomous || activeTurn !== turn) return;
  clearAutonomousWatchdog(autonomous);
  autonomousTurn = undefined;
  activeSubagentIds.clear();
  continuationOwner = undefined;
  turn.nativeTurn = autonomous.nativeTurn;
  turn.textBuffer = '';
  turn.usage = undefined;
  turn.turnError = undefined;
  turn.failureCode = undefined;
  // If the prompt was spliced into an already-running Goal turn, only events
  // from its own admitted user/message onward belong to this user. Earlier
  // Goal text/usage stays out of both the user's final and a duplicate follow-up.
  const firstOwned = autonomous.ownershipResolved ? 0 : Math.max(0, autonomous.pending.findIndex(item =>
    item.method === 'session.event'
    && (item.params.event as { type?: unknown } | undefined)?.type === 'user/message'
    && (item.params.event as { data?: { id?: unknown } } | undefined)?.data?.id === messageId));
  const pending = autonomous.ownershipResolved ? [] : autonomous.pending.slice(firstOwned);
  autonomous.pending.length = 0;
  for (const item of pending) processTurnNotification(turn, item.method, item.params);
}

/** Capture only a positively identified new native turn after the last user
 *  prompt settled. Late assistant events without a fresh turn/start stay
 *  ignored, and aborted native turns never publish their partial text. */
function processAutonomousNotification(method: string, p: Record<string, unknown>): void {
  if (method === 'session.status') {
    const turn = autonomousTurn;
    if (!turn) return;
    if (!turn.ownershipResolved) {
      turn.pending.push({ method, params: p });
      return;
    }
    if (p.status === 'running' && !turn.ended) turn.idleSeen = false;
    if (p.status === 'idle' && turn.ended) {
      turn.idleSeen = true;
      maybeFinishAutonomous(turn);
    }
    return;
  }
  if (method !== 'session.event') return;
  const event = p.event as { type?: unknown; seq?: unknown; data?: Record<string, unknown> } | undefined;
  if (!event) return;
  if (event.type === 'turn/start') {
    const nativeTurn = event.data?.turn;
    if (typeof nativeTurn !== 'number' || !Number.isSafeInteger(nativeTurn) || nativeTurn <= 0) return;
    if (autonomousTurn?.nativeTurn === nativeTurn) return;
    if (autonomousTurn && autonomousTurn.nativeTurn > nativeTurn) return;
    if (!autonomousTurn && nativeTurn <= highestNativeTurn) return;
    const quiescenceParent = autonomousTurn?.quiescenceRequested
      ? autonomousTurn : autonomousQuiescence?.turn;
    if (!continuationOwner && !args.resume && !quiescenceParent) return;
    if (autonomousTurn && !autonomousTurn.quiescenceRequested) {
      // A newer start before the previous terminal is protocol drift. Drop the
      // unfinished capture rather than mixing two native turns into one reply.
      // A waiting Goal capture instead stays alive beside this new candidate.
      clearAutonomousWatchdog(autonomousTurn);
      autonomousTurn = undefined;
    }
    highestNativeTurn = Math.max(highestNativeTurn, nativeTurn);
    const startedAtMs = Date.now();
    const turn: AutonomousTurn = {
      nativeTurn,
      followUpId: quiescenceParent?.followUpId ?? `${dshSessionId}:${nativeTurn}`,
      ownerTurnId: quiescenceParent?.ownerTurnId ?? continuationOwner?.turnId ?? '',
      startedAtMs,
      textBuffer: '',
      toolNames: new Map(),
      ended: false,
      idleSeen: false,
      abandoned: false,
      ownershipResolved: activeTurn === undefined,
      pending: [],
      ...(quiescenceParent ? { quiescenceParent } : {}),
    };
    autonomousTurn = turn;
    if (!turn.ownershipResolved) turn.pending.push({ method, params: p });
    if (args.turnTimeoutMs !== undefined) {
      const timeoutMs = args.turnTimeoutMs;
      turn.timer = setTimeout(() => timeoutAutonomous(turn, timeoutMs, false), timeoutMs);
      turn.hardDeadlineAtMs = startedAtMs
        + Math.min(MAX_TURN_TIMEOUT_MS, timeoutMs * MAX_TURN_DURATION_MULTIPLIER);
      armAutonomousHardTimeout(turn);
    }
    writeLine(`[dsh] autonomous continuation turn ${nativeTurn}...`);
    return;
  }
  const turn = autonomousTurn;
  if (!turn) return;
  if (event.type === 'user/message') {
    const messageId = event.data?.id;
    const source = event.data?.source as { kind?: unknown; goalId?: unknown } | undefined;
    const goalId = source?.kind === 'goal' && typeof source.goalId === 'string' && source.goalId.length > 0
      ? source.goalId : undefined;
    if (goalId) {
      const knownOwner = goalOwners.get(goalId);
      if (knownOwner) turn.ownerTurnId = knownOwner;
      else if (args.resume) {
        // A resumed session must never infer a persistent Goal's owner from the
        // newest unrelated prompt. Suppress it unless creation state proves one.
        turn.ownerTurnId = '';
      } else {
        goalOwners.set(goalId, turn.ownerTurnId);
        persistAutonomousState();
      }
    }
    if (goalId) mergeAutonomousQuiescenceParent(turn);
    const userTurn = activeTurn;
    if (userTurn?.receiptReceived && userTurn.nativeTurn === undefined && messageId === userTurn.messageId) {
      if (!turn.ownershipResolved) turn.pending.push({ method, params: p });
      claimAutonomousForActiveTurn(turn, userTurn, userTurn.messageId!);
      return;
    }
    if (!turn.ownershipResolved) turn.pending.push({ method, params: p });
    resolveAutonomousCandidate(turn);
    return;
  }
  if (event.data?.turn !== turn.nativeTurn) return;
  if (!turn.ownershipResolved) {
    turn.pending.push({ method, params: p });
    // A terminal without user/message cannot gain a later owner proof. Resolve
    // it as continuation output; an empty/cancelled capture publishes nothing.
    if (event.type === 'turn/end') resolveAutonomousCandidate(turn);
    return;
  }
  if (event.type === 'turn/end') {
    if (turn.ended) return;
    handleSessionEvent(turn, event, false);
    const kind = (event.data?.reason as { kind?: unknown } | undefined)?.kind;
    if (kind === 'aborted') turn.abandoned = true;
    if (kind === 'blocked') {
      turn.failureCode = 'execution_failed';
      turn.turnError ??= 'DSH 自主续跑被阻塞，未生成完整最终回复。';
    }
    turn.ended = true;
    maybeFinishAutonomous(turn);
    return;
  }
  if (turn.ended) return;
  rememberGoalCreation(event, turn.ownerTurnId);
  if (event.type === 'tool/call' || event.type === 'tool/result' || event.type === 'assistant/message') {
    refreshAutonomousIdleWatchdog(turn);
    handleSessionEvent(turn, event, false);
  }
}

function handleNotification(method: string, params: unknown): void {
  if (!params || typeof params !== 'object') return;
  const p = params as Record<string, unknown>;
  const sessionNotification = method === 'session.event' || method === 'session.status';
  // Apply the same addressing boundary before buffering and before replay:
  // foreign traffic must never consume this session's bounded ACK capacity.
  if (sessionNotification ? p.sessionId !== dshSessionId : p.parentSessionId !== dshSessionId) return;
  const pendingAck = activeTurn;
  if (pendingAck?.promptAckPending) {
    // Keep one ordered stream across session and subagent notifications until
    // the ACK supplies messageId. Never drop an early receipt on this path:
    // reject the turn explicitly instead of leaving it permanently unsettled.
    if (!appendPendingNotification(pendingAck.pending, { method, params: p }, { dropOldest: false })) {
      rejectActiveTurn(pendingAck, new Error('dsh prompt ACK notification buffer exceeded its capacity'));
    }
    return;
  }
  if (method === 'session.event' || method === 'session.status') {
    if (p.sessionId !== dshSessionId) return;
    const event = method === 'session.event'
      ? p.event as { type?: unknown; data?: Record<string, unknown> } | undefined
      : undefined;
    const nativeTurn = event?.data?.turn;
    const routeAutonomous = autonomousTurn && (method === 'session.status'
      || event?.type === 'user/message' || nativeTurn === autonomousTurn.nativeTurn)
      || (event?.type === 'turn/start' && continuationOwner && activeTurn?.nativeTurn === undefined);
    if (routeAutonomous) {
      processAutonomousNotification(method, p);
      return;
    }
    const turn = activeTurn;
    if (turn && turn.nativeTurn === undefined && typeof nativeTurn === 'number'
      && nativeTurn <= highestNativeTurn) return;
    if (!turn) {
      processAutonomousNotification(method, p);
      return;
    }
    // Buffer until the spliced receipt for our messageId: stale notifications
    // from a previous turn (notably a late idle) must not settle this one.
    if (!turn.receiptReceived) {
      // Bound the buffer (protocol drift: receipt never comes). See
      // appendPendingNotification for why the oldest entry is dropped.
      appendPendingNotification(turn.pending, { method, params: p });
      tryClaimReceipt(turn);
      return;
    }
    processTurnNotification(turn, method, p);
    return;
  }
  if (p.parentSessionId !== dshSessionId) return;
  const childSessionId = typeof p.childSessionId === 'string' && p.childSessionId ? p.childSessionId : undefined;
  if (!childSessionId) return;
  switch (method) {
    case 'subagent.started': {
      if (activeSubagentIds.has(childSessionId)) return;
      activeSubagentIds.add(childSessionId);
      writeLine('↳ 子任务开始');
      if (activeTurn?.receiptReceived) refreshTurnIdleWatchdog(activeTurn);
      if (autonomousTurn) refreshAutonomousIdleWatchdog(autonomousTurn);
      break;
    }
    case 'subagent.finished': {
      const tracked = activeSubagentIds.delete(childSessionId);
      writeLine(`↳ 子任务${p.status === 'ok' ? '完成' : '失败'}`);
      if (!tracked) break;
      if (p.status !== 'ok') {
        const reason = typeof p.stopReason === 'string' ? p.stopReason : 'error';
        const failure = `子任务 ${childSessionId} 未完成（${reason}）。`;
        if (activeTurn) activeTurn.turnError ??= failure;
        if (autonomousTurn) autonomousTurn.turnError ??= failure;
      }
      if (activeTurn?.receiptReceived) refreshTurnIdleWatchdog(activeTurn);
      if (autonomousTurn) refreshAutonomousIdleWatchdog(autonomousTurn);
      break;
    }
    default:
      break;
  }
}

function timeoutTurn(turn: PendingTurn, timeoutMs: number, hardLimit: boolean): void {
  const error = new Error(`dsh turn timed out after ${timeoutMs}ms${hardLimit ? ' (hard limit)' : ''}`);
  rejectActiveTurn(turn, error);
}

function refreshTurnIdleWatchdog(turn: PendingTurn): void {
  if (activeTurn !== turn || args.turnTimeoutMs === undefined) return;
  clearTimeout(turn.timer);
  const timeoutMs = args.turnTimeoutMs;
  const timer = setTimeout(() => {
    if (turn.timer === timer) timeoutTurn(turn, timeoutMs, false);
  }, timeoutMs);
  turn.timer = timer;
}

async function deliverWebPrompt(turn: PendingTurn, content: string): Promise<void> {
  // Consume the first-turn identity preamble only once DSH durably accepted the
  // prompt (persistent user/message) or the model started emitting output. A
  // queued removal before execution must leave firstTurn set so the next turn
  // resends the preamble. Publishing the native thread is separate and happens
  // for any attributable terminal, including a no-output canceled/error turn.
  const acceptFirstTurn = () => {
    publishNativeThread();
    if (firstTurn) {
      firstTurn = false;
      markFirstTurnAccepted();
    }
  };
  const reason = await webSession!.prompt({
    requestId: turn.webRequestId!, content, signal: turn.webLifetime!.signal,
    onAccept() {
      if (activeTurn === turn) acceptFirstTurn();
    },
    event(event) {
      if (activeTurn === turn) {
        // A blank DSH session and an HTTP prompt receipt may still be in
        // memory before DSH checkpoints its first step to disk.
        if (event.type !== 'turn/end') acceptFirstTurn();
        processTurnNotification(turn, 'session.event', { event });
      }
    },
  });
  // Terminal fallback: the DSH session exists for every attributable terminal.
  // Publish identity only — do NOT consume firstTurn here, since a queued
  // removal/error may never have run the preamble-bearing prompt.
  publishNativeThread();
  processTurnNotification(turn, 'session.status', { status: 'idle', reason });
}

async function deliverSdkPrompt(
  turn: PendingTurn,
  content: string,
  completion: Promise<void>,
  startPromptAck?: DshQueuedInput['startPromptAck'],
): Promise<void> {
  // The watchdog may fire (or the runtime exit) before the prompt is ACKed,
  // e.g. on a loaded host. Awaiting only the request would leave that
  // rejection unhandled — the runner dies with exit 1 and no final reply —
  // and would keep a timed-out turn waiting for an ACK that may never come.
  // Racing the turn is safe: it cannot resolve before the ACK, because its
  // notifications stay buffered until the ACK's messageId claims the receipt.
  const requestPrompt = () => Promise.race([
    client.request<unknown>('session/prompt', {
      sessionId: dshSessionId,
      contentBlocks: [{ type: 'text', text: content }],
    }, PROMPT_ACK_TIMEOUT_MS),
    completion,
  ]);
  const ack = startPromptAck ? await startPromptAck(requestPrompt) : await requestPrompt();
  const messageId = parsePromptMessageId(ack);
  emitMarker('thread', { threadId: dshSessionId });
  // The ACK's messageId correlates this turn's events: notifications may
  // already be buffered (they can precede the response), and a late idle
  // from the previous turn must not settle this one.
  if (activeTurn === turn) {
    turn.promptAckPending = false;
    turn.messageId = messageId;
    tryClaimReceipt(turn);
  }
  // Commit firstTurn only after the prompt was accepted: a rejected first
  // prompt must keep the identity preamble for the retry (double-send guard).
  firstTurn = false;
}

function markContinuationFinalEmitted(turn: PendingTurn): void {
  if (!turn.turnId) return;
  finalEmittedTurnIds.add(turn.turnId);
  if (goalOwners.size > 0) persistAutonomousState();
  flushAutonomousOutbox();
}

async function runTurn({ content, turnId, requestId, startPromptAck }: DshQueuedInput): Promise<void> {
  // Keep the previous continuation owner until user/message proves which
  // native turn this prompt entered; its inbox receipt alone is not ownership.
  // Persist before sending: the SDK can create history before returning the
  // prompt ACK that lets the daemon save its native session ID.
  if (!webSession) recordNativeSessionMayExist();
  const startedAtMs = Date.now();
  writeLine();
  writeLine('[user]');
  writeLine(content);
  writeLine();
  writeLine('[dsh] thinking...');

  const promptContent = firstTurn ? `${buildPreamble()}${content}` : content;

  let turn!: PendingTurn;
  const turnPromise = new Promise<void>((resolve, reject) => {
    turn = {
      resolve,
      reject,
      startedAtMs,
      turnId,
      textBuffer: '',
      toolNames: new Map(),
      pending: [],
      receiptReceived: false,
      promptAckPending: !args.webGateway,
      ...(args.webGateway ? { webRequestId: requestId, webLifetime: new AbortController() } : {}),
    };
    activeTurn = turn;
    if (args.turnTimeoutMs !== undefined) {
      const timeoutMs = args.turnTimeoutMs;
      const hardTimeoutMs = Math.min(MAX_TURN_TIMEOUT_MS, timeoutMs * MAX_TURN_DURATION_MULTIPLIER);
      turn.timer = setTimeout(() => timeoutTurn(turn, timeoutMs, false), timeoutMs);
      turn.hardTimer = setTimeout(() => timeoutTurn(turn, hardTimeoutMs, true), hardTimeoutMs);
    }
  });

  try {
    if (turn.webRequestId) {
      await Promise.race([deliverWebPrompt(turn, promptContent), turnPromise]);
    } else {
      await deliverSdkPrompt(turn, promptContent, turnPromise, startPromptAck);
    }
  } catch (err) {
    rejectActiveTurn(turn, err instanceof Error ? err : new Error(String(err)));
    throw err;
  }

  await turnPromise;
  if (shuttingDown) return;

  const completedAtMs = Date.now();
  const finalText = turn.failureCode && turn.turnError
    ? turn.turnError
    : turn.textBuffer.trim() ? turn.textBuffer
      : turn.turnError ? `dsh 执行出错：${turn.turnError}` : EMPTY_TURN_REPLY;
  emitMarker('final', {
    content: finalText,
    ...(turn.failureCode ? { errorCode: turn.failureCode } : {}),
    ...(turn.usage ? { usage: turn.usage } : {}),
    startedAtMs,
    completedAtMs,
  });
  markContinuationFinalEmitted(turn);
  if (finalText === EMPTY_TURN_REPLY) writeLine('[dsh] completed without text output; sent a diagnostic reply.');
}

function isFatalRunnerError(err: unknown): boolean {
  const msg = errorMessage(err);
  return msg.includes('timed out')
    || msg.includes('exited')
    || msg.includes('not running');
}

async function drainQueue(): Promise<void> {
  if (processing || shuttingDown) return;
  processing = true;
  try {
    while (queue.length > 0 && !shuttingDown) {
      const next = queue.shift()!;
      try {
        await runTurn(next);
      } catch (err) {
        if (shuttingDown) return;
        const now = Date.now();
        const message = `dsh runner error: ${errorMessage(err)}`;
        writeLine(message);
        emitMarker('final', { content: message, startedAtMs: now, completedAtMs: now,
          ...(args.webGateway ? { errorCode: 'execution_failed' } : {}) });
        if (isFatalRunnerError(err)) {
          // The child is wedged or gone: recycle the runner so botmux starts a
          // new runner that resumes the same native session for the next turn.
          if (webSession) {
            if (next.requestId && errorMessage(err).includes('timed out')) await webSession.cancelQueued(next.requestId);
            webSession.close();
          } else {
            client.kill();
          }
          setTimeout(() => process.exit(1), 100);
          return;
        }
      }
      if (!shuttingDown) prompt();
    }
  } finally {
    processing = false;
  }
}

function enqueueLine(line: string): void {
  if (shuttingDown) return;
  const trimmed = line.trim();
  if (!trimmed) return;
  if (!trimmed.startsWith(DSH_MARKER)) {
    writeLine('[dsh] ignoring non-frame input');
    return;
  }
  const encoded = trimmed.slice(DSH_MARKER.length);
  try {
    const decoded = JSON.parse(Buffer.from(encoded, 'base64').toString('utf8')) as {
      type?: string;
      content?: unknown;
      replyTurnId?: unknown;
    };
    if (decoded?.type === 'message' && typeof decoded.content === 'string') {
      const testBarrier = process.env[DSH_TEST_READY_FLUSH_BARRIER_ENV] === '1'
        ? parseDshTestReadyFlushBarrierContent(decoded.content)
        : undefined;
      if (testBarrier) {
        // This frame shares the runner's stdin order with ordinary prompts. Chain
        // its RPC after their ACK operations so the fake server observes all
        // earlier prompt writes before logging this exact nonce.
        void enqueueDshTestRpcOperation(() =>
          client.request('botmux/test-barrier', { nonce: testBarrier }, HANDSHAKE_TIMEOUT_MS),
        ).catch(err => writeLine(`[dsh] test barrier error: ${errorMessage(err)}`));
        return;
      }
      const replyTurnId = typeof decoded.replyTurnId === 'string' && decoded.replyTurnId ? decoded.replyTurnId : undefined;
      queue.push({ content: decoded.content, turnId: replyTurnId, startPromptAck: reserveDshTestPromptAck(),
        requestId: args.webGateway ? (replyTurnId ?? randomUUID()) : undefined });
      // Human intervention must not be held behind an unbounded native wait.
      // Settle the yielded prompt as a late-recovery origin and let its eventual
      // summary arrive as follow_up while this new input enters DSH's inbox.
      if (activeTurn?.quiescenceRequested) settleActiveTurn(activeTurn);
      void drainQueue();
    }
  } catch (err) {
    writeLine(`[dsh] bad botmux input: ${errorMessage(err)}`);
  }
}

function handleInput(data: Buffer): void {
  const text = data.toString('utf8');
  for (const ch of text) {
    if (ch === '\u0003') {
      void stopRunner(130);
      return;
    } else if (ch === '\r' || ch === '\n') {
      const line = inputBuffer;
      inputBuffer = '';
      enqueueLine(line);
    } else if (ch === '\u007f' || ch === '\b') {
      inputBuffer = inputBuffer.slice(0, -1);
    } else {
      inputBuffer += ch;
    }
  }
}

async function main(): Promise<void> {
  registerPromptOverrideResolver();
  const profileName = args.dshProfile?.trim() || DEFAULT_DSH_PROFILE;
  // Sessions live under the native dsh home (~/.dsh/sessions/botmux/<id>),
  // not ~/.botmux — the adapter binds ~/.dsh into the sandbox.
  const sessionRoot = args.webGateway
    ? join(resolveBotmuxDataDir(), 'dsh-web', args.sessionId)
    : join(dshHomeDir(), 'sessions', 'botmux', args.sessionId);
  const newRoot = mkdirSync(sessionRoot, { recursive: true });
  restoreAutonomousState(join(sessionRoot, '.botmux-autonomous-state.json'));
  const markerPath = join(sessionRoot, UNSTARTED_MARKER);
  // Missing history for a legacy or previously attempted session is not
  // evidence of a first launch. Only a newly created root starts this state.
  if (!args.resume && newRoot) {
    atomicWriteFileSync(markerPath, UNSTARTED_STATE, { mode: 0o600, durable: true, followTargetSymlink: false });
  }
  if (hasUnstartedMarker(markerPath)) unstartedMarker = markerPath;
  if (args.webGateway) {
    firstTurnAcceptedMarkerPath = join(sessionRoot, FIRST_TURN_ACCEPTED_MARKER);
  }
  if (args.webGateway && args.webTokenFile) {
    if (!/^session-[A-Za-z0-9_-]{1,160}$/.test(dshSessionId)) throw new Error('Invalid DSH Web session ID');
    webSession = new DshWebSession({
      base: dshWebUrl(args.webGateway, 'DSH Web API Gateway'), tokenFile: args.webTokenFile,
      sessionId: dshSessionId, cwd, model: args.model?.trim(),
      canCreate: !args.resume || Boolean(!args.resumeSessionId && unstartedMarker),
    });
    if (await webSession.initialize()) {
      if (args.resumeSessionId) {
        // Re-send the identity preamble after a restart only if the original
        // first turn was never durably accepted (e.g. queued-then-canceled).
        firstTurn = !readFirstTurnAccepted();
        publishNativeThread();
      }
    }
    if (!shuttingDown) {
      writeLine('dsh connected (official Web API Gateway).');
      listenForInput();
    }
    return;
  }
  ensureProfileDir(profileName, args.dshBin);

  // Credentials from ~/.dsh/.credentials.yaml fill gaps; the ambient
  // environment (bots.json env) wins on conflict, and the runner's
  // session/cwd always win.
  const env: NodeJS.ProcessEnv = {
    ...loadCredentials(),
    ...process.env,
    DSH_SESSION_ROOT: sessionRoot,
    DSH_CWD: cwd,
    ...(args.turnTimeoutMs !== undefined
      ? { BOTMUX_DSH_ASK_TIMEOUT_MS: String(Math.max(1000, args.turnTimeoutMs - 5000)) }
      : {}),
  };
  const launchArgs = ['--profile', profileName];
  if (args.bridgePatch) launchArgs.push(`--patch=${args.bridgePatch}`);
  const selection = resolveDshModel({
    dshBin: args.dshBin, launchArgs, cwd, env, dshHome: dshHomeDir(), model: args.model,
  });
  process.stderr.write(`[botmux:dsh] ${JSON.stringify({ profile: profileName, ...selection })}\n`);
  client = new DshJsonRpcClient(args.dshBin, launchArgs, env, cwd);
  client.onNotification = handleNotification;
  client.onExit = (code, signal) => {
    if (shuttingDown) return;
    const message = `dsh process exited unexpectedly (code=${code}, signal=${signal})`;
    writeLine(message);
    if (activeTurn) rejectActiveTurn(activeTurn, new Error(message));
    if (autonomousTurn) clearAutonomousWatchdog(autonomousTurn);
    autonomousTurn = undefined;
    if (autonomousQuiescence?.turn) clearAutonomousWatchdog(autonomousQuiescence.turn);
    autonomousQuiescence = undefined;
    autonomousOutbox.length = 0;
    continuationOwner = undefined;
    activeSubagentIds.clear();
    setTimeout(() => process.exit(1), 100);
  };
  client.start();

  // A plugin provider registers its models asynchronously after the plugin
  // loader settles, so an initialize sent right after spawn can be rejected
  // with "has no configured model" until that finishes.
  const handshakeDeadline = Date.now() + INITIALIZE_TIMEOUT_MS;
  let initializeResult: unknown;
  for (;;) {
    try {
      initializeResult = await client.request<unknown>(
        'initialize',
        {
          cwd,
          provider: selection.provider,
          model: selection.model,
          maxTokens: DEFAULT_MAX_TOKENS,
          // Optional adapter-owned effort for the resolved route. Omit the
          // key entirely when unknown so older SDKs see the original payload;
          // the server stores it and reuses it for both create and resume.
          ...(selection.reasoningEffort
            ? { reasoningEffort: selection.reasoningEffort }
            : {}),
        },
        Math.max(1, handshakeDeadline - Date.now()),
      );
      break;
    } catch (err) {
      if (!errorMessage(err).includes('has no configured model')
        || Date.now() + INITIALIZE_RETRY_INTERVAL_MS >= handshakeDeadline) throw err;
      await new Promise(resolve => setTimeout(resolve, INITIALIZE_RETRY_INTERVAL_MS));
    }
  }
  if (shuttingDown) return;
  const { serverInfo } = parseInitializeResult(initializeResult);
  writeLine(`dsh connected (${serverInfo.name} ${serverInfo.version}).`);
  if (args.resume) {
    let restored = false;
    try {
      const result = await client.request<unknown>('session/resume', { sessionId: dshSessionId }, HANDSHAKE_TIMEOUT_MS);
      if (shuttingDown) return;
      restored = true;
      recordNativeSessionMayExist();
      if (!isRecord(result)) throw new Error('invalid session/resume result');
      // Native resume preserves its stored directory; initialize.cwd does not
      // override it. Botmux's selected workspace remains the execution target.
      // A stored cwd that no longer exists (e.g. a removed worktree) cannot be
      // canonicalized: treat it as a mismatch and run working-directory/set
      // against the current valid workspace instead of throwing before the
      // sync. Post-set verification still fails closed when the returned cwd
      // cannot be canonicalized to the current one.
      const canonicalOrUndefined = (value: string): string | undefined => {
        try {
          return realpathSync(value);
        } catch {
          return undefined;
        }
      };
      const matchesCwd = (value: unknown): boolean => {
        if (!isRecord(value) || typeof value.cwd !== 'string' || !isAbsolute(value.cwd)) return false;
        const nativeReal = canonicalOrUndefined(value.cwd);
        const currentReal = canonicalOrUndefined(cwd);
        return nativeReal !== undefined && currentReal !== undefined && nativeReal === currentReal;
      };
      const directory = await client.request<unknown>('session/working-directory/get', { sessionId: dshSessionId }, HANDSHAKE_TIMEOUT_MS);
      if (shuttingDown) return;
      if (!isRecord(directory) || typeof directory.cwd !== 'string' || !isAbsolute(directory.cwd)) {
        throw new Error('invalid session/working-directory/get result');
      }
      if (!matchesCwd(directory)) {
        const changed = await client.request<unknown>('session/working-directory/set', { sessionId: dshSessionId, path: cwd }, HANDSHAKE_TIMEOUT_MS);
        if (shuttingDown) return;
        if (!matchesCwd(changed)) throw new Error('DSH did not apply the selected working directory');
      }
    } catch (err) {
      if (shuttingDown) return;
      // DSH reports missing sessions as an internal error. Match the exact
      // ID and message as the code alone also covers locks/corruption.
      const definitelyUnstarted = !restored && !args.resumeSessionId && unstartedMarker
        && err instanceof DshRpcError && err.rpcCode === -32603
        && err.rpcMessage === `session ${JSON.stringify(dshSessionId)} not found`
        && readdirSync(sessionRoot).length === 1 && hasUnstartedMarker(markerPath);
      if (!definitelyUnstarted) {
        throw new Error(`Cannot resume exact DSH session ${dshSessionId}: ${errorMessage(err)}. `
          + 'No fresh session was started. Use a DSH SDK profile with session/resume support (tested with 0.2.1-rc.2).');
      }
      writeLine('dsh: no previous conversation was created; ready to accept the first prompt.');
    }
    if (restored) {
      firstTurn = false;
      emitMarker('thread', { threadId: dshSessionId });
    }
  }
  // A hint only: the worker discovers the exact runner/RPC child in procfs.
  // Emit before the visible prompt can release the first queued model input.
  listenForInput();
}

function listenForInput(): void {
  emitMarker('process_ready', {});
  if (process.stdin.isTTY) process.stdin.setRawMode(true);
  process.stdin.resume();
  process.stdin.on('data', handleInput);
  process.stdin.on('end', () => { void stopRunner(0); });
  prompt();
}

async function stopRunner(code: number): Promise<void> {
  if (shuttingDown) return;
  shuttingDown = true;
  queue.length = 0;
  if (autonomousTurn) clearAutonomousWatchdog(autonomousTurn);
  autonomousTurn = undefined;
  if (autonomousQuiescence?.turn) clearAutonomousWatchdog(autonomousQuiescence.turn);
  autonomousQuiescence = undefined;
  autonomousOutbox.length = 0;
  continuationOwner = undefined;
  activeSubagentIds.clear();
  process.stdin.pause();
  activeTurn?.webLifetime?.abort();
  if (webSession && code === 130 && activeTurn?.webRequestId && !await webSession.cancelQueued(activeTurn.webRequestId)) {
    writeLine('Use DSH Web to stop a running turn. The Gateway only supports session-wide cancellation.');
  }
  webSession?.close();
  await client?.shutdown();
  process.exit(code);
}

process.on('SIGTERM', () => { void stopRunner(0); });

main().catch(async err => {
  output.error(`dsh runner failed: ${errorMessage(err)}\n`);
  await stopRunner(1);
});

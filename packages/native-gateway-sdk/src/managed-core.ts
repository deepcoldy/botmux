import { spawn, type ChildProcess, type SpawnOptions } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { writeSync } from 'node:fs';
import { createServer } from 'node:net';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { NATIVE_GATEWAY_CORE_CREDENTIAL_ENV } from '../../../src/core/native-gateway-credential.js';
import type { NativeGatewayCoreLaunch } from '../../../src/core/native-gateway-contract.js';
import { parseNativeGatewayCoreLaunch } from './protocol.js';
import {
  forgetNativeGatewayCoreGeneration,
  reclaimNativeGatewayCoreGeneration,
  NativeGatewayCoreGenerationCommitError,
  recordNativeGatewayCoreGeneration,
  validateNativeGatewayCoreGenerationLocation,
  type NativeGatewayCoreGeneration,
} from './internal/generation.js';
import {
  nativeGatewayProcessRuntime,
  type NativeGatewayProcessRuntime,
} from './internal/process.js';

export {
  forgetNativeGatewayCoreGeneration,
  isNativeGatewayCoreOnlyCommandLine,
  nativeGatewayCoreGenerationFile,
  NativeGatewayCoreReclaimError,
  NativeGatewayCoreGenerationCommitError,
  readNativeGatewayCoreGeneration,
  recordNativeGatewayCoreGeneration,
  reclaimNativeGatewayCoreGeneration,
} from './internal/generation.js';
export type {
  NativeGatewayCoreGeneration,
  ReclaimNativeGatewayCoreOptions,
} from './internal/generation.js';
export type {
  NativeGatewayProcessAttestation,
  NativeGatewayProcessBirth,
  NativeGatewayProcessInspection,
  NativeGatewayProcessRuntime,
} from './internal/process.js';

export interface NativeGatewayManagedCoreSettings {
  botId: string;
  cli: string;
  backend: 'hc' | 'tmux';
  workingDirectory: string;
  stateDir: string;
  port: number;
  model?: string;
  customizationDir?: string;
  /** Keep this terminal range distinct from fleet and other native gateways. */
  webProxyBasePort: number;
}

/** Accepted for backwards-compatible deserialization of historical pty config. */
export type NativeGatewayManagedCoreSettingsInput = Omit<NativeGatewayManagedCoreSettings, 'backend'> & {
  backend: NativeGatewayManagedCoreSettings['backend'] | 'pty';
};

function normalizeManagedCoreSettings(
  input: NativeGatewayManagedCoreSettingsInput,
): NativeGatewayManagedCoreSettings {
  return { ...input, backend: input.backend === 'pty' ? 'hc' : input.backend };
}

export interface NativeGatewayManagedCoreHandle {
  readonly pid: number;
  /** Fresh per start. Memory/wire only: the SDK never writes or logs it. */
  readonly credential: string;
  readonly url: string;
  stop(): Promise<void>;
}

export interface NativeGatewayCoreProofInput {
  pid: number;
  credential: string;
  url: string;
  botId: string;
  signal?: AbortSignal;
}

export interface NativeGatewayManagedCoreOptions {
  onExit?: (code: number | null) => void;
  signal?: AbortSignal;
  /** Test/embedding seam; production uses node:child_process.spawn directly. */
  spawn?: (command: string, args: string[], options: SpawnOptions) => ChildProcess;
  /** Base environment to project; defaults to process.env. This is a denylist, not a sandbox. */
  env?: NodeJS.ProcessEnv;
  /** Additional platform credential variable names to remove from the base environment. */
  secretEnv?: readonly string[];
  startupTimeoutMs?: number;
  shutdownTimeoutMs?: number;
  killWaitMs?: number;
  proofTimeoutMs?: number;
  /** Mandatory recovery journal. The host must hold its instance lock for the whole lifetime. */
  generation: { file: string; configId: string };
  runtime?: NativeGatewayProcessRuntime;
  /** Directory fsync adapter for a host filesystem; defaults to durable directory fsync. */
  generationDirectorySync?: (file: string) => void;
  /** Caller-owned descriptors; the SDK neither opens, rotates nor closes them. */
  logFds?: { out?: number; err?: number };
  /** Port-probe seam for an embedding runtime; defaults to dual 127.0.0.1/0.0.0.0 bind checks. */
  portProbe?: (port: number) => Promise<void>;
  /** Required authenticated PID/bot/boot/protocol proof after the exact ready line. */
  prove: (input: NativeGatewayCoreProofInput) => Promise<void>;
}

export class NativeGatewayManagedCoreSettingsError extends Error {
  override readonly name = 'NativeGatewayManagedCoreSettingsError';
  constructor(readonly code: string) { super(code); }
}

/** 32 random bytes, base64url without padding (43 characters). */
export function generateNativeGatewayCoreCredential(): string {
  return randomBytes(32).toString('base64url');
}

const EXACT_REDACTED_ENV = new Set([
  'BOTMUX', 'BOTS_CONFIG', 'SESSION_DATA_DIR', '__OWNER_OPEN_ID', 'WEB_EXTERNAL_PORT',
  'LARK_APP_ID', 'LARK_APP_SECRET', 'GITHUB_TOKEN', 'GH_TOKEN',
  'ONCALL_SERVICE_SECRET', 'ONCALL_IDENTITY_APP_ID', 'ONCALL_IDENTITY_APP_SECRET', 'ONCALL_IDENTITY_BRAND',
  'NODE_CHANNEL_FD', 'NODE_CHANNEL_SERIALIZATION_MODE', 'NODE_OPTIONS', 'NODE_PATH',
  'BUN_OPTIONS', 'TSX_TSCONFIG_PATH', 'LD_PRELOAD', 'LD_AUDIT', 'DYLD_INSERT_LIBRARIES',
  'TMUX', 'TMUX_PANE', 'HC_SESSION', 'HC_SOCKET', 'HC_TERMINAL_ID', 'HC_TERMINAL_SOCKET',
  'CLAUDECODE', 'CLAUDE_CODE_CHILD_SESSION', 'CLAUDE_CODE_SESSION_ID', 'CLAUDE_CODE_ENTRYPOINT',
  'CLAUDE_CODE_EXECPATH', 'CLAUDE_PID', 'CLAUDE_EFFORT', 'CLAUDE_CONFIG_DIR', 'CODEX_HOME',
  'CJADK_INTERACTIVE', 'IS_SANDBOX',
]);
const REDACTED_PREFIXES = ['BOTMUX_', 'DINGTALK_', 'WECOM_', 'LARK_', 'FEISHU_', 'WORKFLOW_'];

function assertSettings(settings: NativeGatewayManagedCoreSettings): void {
  if (!Number.isSafeInteger(settings.port) || settings.port < 1024 || settings.port > 65_535
    || !/^local_[A-Za-z0-9._-]{1,120}$/.test(settings.botId)
    || !/^[a-z][a-z0-9-]*$/.test(settings.cli) || !['hc', 'tmux'].includes(settings.backend)
    || !isAbsolute(settings.workingDirectory) || settings.workingDirectory.includes('\0')
    || !isAbsolute(settings.stateDir) || settings.stateDir.includes('\0')
    || (settings.model !== undefined && (!settings.model || settings.model.length > 2048 || settings.model.includes('\0')))
    || (settings.customizationDir !== undefined
      && (!isAbsolute(settings.customizationDir) || settings.customizationDir.includes('\0')))
    || !Number.isSafeInteger(settings.webProxyBasePort)
    || settings.webProxyBasePort < 1 || settings.webProxyBasePort > 65_535) {
    throw new NativeGatewayManagedCoreSettingsError('invalid_native_gateway_managed_core_settings');
  }
}

/**
 * Project a gateway environment into a dedicated core. Ordinary variables such
 * as PATH/HOME survive; this is intentionally not described as a complete
 * allowlist sandbox. Botmux/IM/session/workflow authority is removed before
 * the explicit safe Core configuration is added, except for the non-credential
 * BOTMUX_FENCED_RUN safety marker required by repository test fences.
 */
export function nativeGatewayManagedCoreEnvironment(
  input: NativeGatewayManagedCoreSettingsInput,
  baseEnv: NodeJS.ProcessEnv = process.env,
  secretEnv: readonly string[] = [],
): NodeJS.ProcessEnv {
  const settings = normalizeManagedCoreSettings(input);
  assertSettings(settings);
  const env: NodeJS.ProcessEnv = { ...baseEnv };
  const extraSecrets = new Set(secretEnv);
  for (const key of Object.keys(env)) {
    // fenced-run's marker is the sole inherited BOTMUX_* exception: removing
    // it would detach a test/plugin child from the repository's HOME/tmux/
    // systemd fences. Every actual Core/configuration/session key is removed.
    if (key === 'BOTMUX_FENCED_RUN') continue;
    if (EXACT_REDACTED_ENV.has(key) || extraSecrets.has(key)
      || REDACTED_PREFIXES.some(prefix => key.startsWith(prefix))) delete env[key];
  }
  return {
    ...env,
    BOTMUX_CORE_ONLY: '1',
    BOTMUX_NATIVE_GATEWAY_CORE: '1',
    BOTMUX_CORE_SKIP_DOTENV: '1',
    BOTMUX_API_ONLY_BOT: settings.botId,
    BOTMUX_API_PORT: String(settings.port),
    BOTMUX_CORE_STATE_DIR: resolve(settings.stateDir),
    BOTMUX_CORE_CLI: settings.cli,
    BOTMUX_CORE_BACKEND: settings.backend,
    BOTMUX_CORE_WORKING_DIR: resolve(settings.workingDirectory),
    BOTMUX_CORE_BOT_CONFIG: '{}',
    ...(settings.model ? { BOTMUX_CORE_MODEL: settings.model } : {}),
    BOTMUX_CORE_CUSTOMIZATION_DIR: settings.customizationDir
      ? resolve(settings.customizationDir) : join(dirname(resolve(settings.stateDir)), 'customization'),
    BOTMUX_WORKER_HTTP_HOST: '127.0.0.1',
    WEB_EXTERNAL_HOST: '127.0.0.1',
    BOTMUX_NO_CLAIM: '1',
    BOTMUX_CORE_WEB_PROXY_BASE_PORT: String(settings.webProxyBasePort),
  };
}

async function checkPort(port: number): Promise<void> {
  for (const host of ['127.0.0.1', '0.0.0.0']) {
    await new Promise<void>((resolve, reject) => {
      const server = createServer();
      server.once('error', () => reject(new Error('native_gateway_core_port_unavailable')));
      server.listen({ host, port, exclusive: true }, () => server.close(error => error ? reject(error) : resolve()));
    });
  }
}

function pause(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise(resolve => {
    const finish = () => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', finish);
      resolve();
    };
    const timer = setTimeout(finish, ms);
    signal?.addEventListener('abort', finish, { once: true });
  });
}

async function waitForPort(
  probe: (port: number) => Promise<void>, port: number, waitMs: number, signal?: AbortSignal,
): Promise<void> {
  const deadline = Date.now() + waitMs;
  for (;;) {
    try { await probe(port); return; }
    catch (error) { if (Date.now() >= deadline) throw error; }
    await pause(Math.min(50, Math.max(1, deadline - Date.now())), signal);
    if (signal?.aborted) throw new Error('native_gateway_core_start_aborted');
  }
}

function timeoutError(code: string): Error {
  const error = new Error(code);
  error.name = 'NativeGatewayManagedCoreLifecycleError';
  return error;
}

/** Last-resort cleanup for an exception before the regular stop closure exists. */
async function terminateSpawnedChild(child: ChildProcess, graceMs: number, killWaitMs: number): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) return;
  let exited = false;
  const exit = new Promise<void>(resolve => child.once('exit', () => { exited = true; resolve(); }));
  const wait = (ms: number) => exited ? Promise.resolve(true) : new Promise<boolean>(resolve => {
    const timer = setTimeout(() => resolve(false), ms);
    void exit.then(() => { clearTimeout(timer); resolve(true); });
  });
  try { child.stdout?.resume(); child.stderr?.resume(); } catch { /* still terminate below */ }
  child.kill('SIGTERM');
  if (!exited && !await wait(graceMs)) {
    child.kill('SIGKILL');
    if (!await wait(killWaitMs)) throw timeoutError('native_gateway_core_stop_timeout');
  }
}

/**
 * Start one directly-spawned, managed core. The caller must resolve the launch
 * descriptor from its own host build, hold the generation file's instance lock,
 * and prove the core through NativeGatewayCoreClient in `prove`.
 *
 * No shell, automatic network replay, process-group kill or external-core
 * adoption is performed. Only the child created by this invocation is stopped.
 */
export async function startNativeGatewayManagedCore(
  input: NativeGatewayManagedCoreSettingsInput,
  launchInput: NativeGatewayCoreLaunch | string,
  options: NativeGatewayManagedCoreOptions,
): Promise<NativeGatewayManagedCoreHandle> {
  const settings = normalizeManagedCoreSettings(input);
  assertSettings(settings);
  const launch = parseNativeGatewayCoreLaunch(launchInput);
  const runtime = options.runtime ?? nativeGatewayProcessRuntime;
  const graceMs = options.shutdownTimeoutMs ?? 12_000;
  const killWaitMs = options.killWaitMs ?? 5_000;
  const startupTimeoutMs = options.startupTimeoutMs ?? 60_000;
  const proofTimeoutMs = options.proofTimeoutMs ?? 10_000;
  for (const value of [graceMs, killWaitMs, startupTimeoutMs, proofTimeoutMs]) {
    if (!Number.isSafeInteger(value) || value < 0) {
      throw new NativeGatewayManagedCoreSettingsError('invalid_native_gateway_managed_core_timeout');
    }
  }
  validateNativeGatewayCoreGenerationLocation(options.generation.file, options.generation.configId);
  if (options.signal?.aborted) throw timeoutError('native_gateway_core_start_aborted');
  const previous = await reclaimNativeGatewayCoreGeneration({
    file: options.generation.file,
    configId: options.generation.configId,
    graceMs, killWaitMs, signal: options.signal, runtime,
  });
  if (options.signal?.aborted) throw timeoutError('native_gateway_core_start_aborted');
  const probe = options.portProbe ?? checkPort;
  if (previous === 'reclaimed' || previous === 'stale') await waitForPort(probe, settings.port, killWaitMs, options.signal);
  else await probe(settings.port);
  if (options.signal?.aborted) throw timeoutError('native_gateway_core_start_aborted');

  const env = nativeGatewayManagedCoreEnvironment(settings, options.env ?? process.env, options.secretEnv);
  const credential = generateNativeGatewayCoreCredential();
  env[NATIVE_GATEWAY_CORE_CREDENTIAL_ENV] = credential;
  // Direct spawn is the final consumer of the validated descriptor. shell is
  // explicitly false and no part of the descriptor is concatenated or logged.
  const child = (options.spawn ?? spawn)(launch.command, launch.args, {
    cwd: settings.workingDirectory,
    env,
    shell: false,
    stdio: ['ignore', 'pipe', options.logFds?.err ?? 'pipe'],
  });
  let stopForCatch: (() => Promise<void>) | undefined;
  let recordedForCatch: NativeGatewayCoreGeneration | undefined;
  try {
  const corePid = child.pid;
  let recorded: NativeGatewayCoreGeneration | undefined;
  if (corePid) {
    try {
      recorded = recordNativeGatewayCoreGeneration({
        file: options.generation.file,
        configId: options.generation.configId,
        corePid,
        coreBotId: settings.botId,
        port: settings.port,
        stateDir: resolve(settings.stateDir),
        runtime,
        directorySync: options.generationDirectorySync,
      });
    } catch (error) {
      if (error instanceof NativeGatewayCoreGenerationCommitError) recordedForCatch = error.generation;
      throw error;
    }
  }
  recordedForCatch = recorded;
  // A child without a durable birth record is already unmanageable. Do not let
  // it run through the ready window without a recovery identity.
  if (!recorded) throw timeoutError('native_gateway_core_generation_not_recorded');

  let exited = false;
  let stopping = false;
  let ready = false;
  let forgetError: Error | undefined;
  let stopPromise: Promise<void> | undefined;
  let abort = () => {};
  let exitResolve!: () => void;
  const exit = new Promise<void>(resolve => { exitResolve = resolve; });
  let readyResolve!: () => void;
  let readyReject!: (error: Error) => void;
  const readiness = new Promise<void>((resolve, reject) => { readyResolve = resolve; readyReject = reject; });
  const lines = child.stdout ? createInterface({ input: child.stdout }) : undefined;
  if (options.logFds?.out !== undefined && child.stdout) {
    const fd = options.logFds.out;
    child.stdout.on('data', (chunk: Buffer) => { try { writeSync(fd, chunk); } catch { /* disk I/O cannot stall stdout */ } });
  }
  const expected = `[core-only] listening on 127.0.0.1:${settings.port} (bot ${settings.botId}, cli ${settings.cli})`;
  let pendingLineBytes = 0;
  let stdoutOverflow = false;
  child.stdout?.on('data', (chunk: Buffer) => {
    if (ready || exited || stopping || stdoutOverflow) return;
    const newline = chunk.lastIndexOf(0x0a);
    pendingLineBytes = newline >= 0 ? chunk.length - newline - 1 : pendingLineBytes + chunk.length;
    if (pendingLineBytes <= 64 * 1024) return;
    // readline otherwise retains an unterminated line without a byte bound.
    stdoutOverflow = true;
    lines?.close();
    readyReject(new Error('native_gateway_core_stdout_line_too_long'));
  });
  lines?.on('line', line => {
    if (!stopping && !exited && !ready && !stdoutOverflow && line === expected) {
      ready = true;
      // Readiness is the only line this startup reader needs. Closing it here
      // also prevents post-ready partial lines from accumulating in memory.
      lines.close();
      readyResolve();
    }
  });
  child.stderr?.resume();

  const finalizeExit = (code: number | null) => {
    if (exited) return;
    exited = true;
    options.signal?.removeEventListener('abort', abort);
    lines?.close();
    if (recorded) {
      try { forgetNativeGatewayCoreGeneration(options.generation.file, recorded); }
      catch (error) { forgetError = error instanceof Error ? error : new Error('native_gateway_core_generation_cleanup_failed'); }
    }
    exitResolve();
    if (!ready) readyReject(forgetError ?? timeoutError('native_gateway_core_exited_before_ready'));
    else if (!stopping) options.onExit?.(code);
  };
  child.once('exit', finalizeExit);
  child.on('error', () => {
    readyReject(timeoutError('native_gateway_core_child_error'));
    if (!child.pid) finalizeExit(null);
  });

  const waitExit = (ms: number): Promise<boolean> => {
    if (exited) return Promise.resolve(true);
    return new Promise(resolve => {
      const timer = setTimeout(() => resolve(false), ms);
      const onDone = () => { clearTimeout(timer); resolve(true); };
      void exit.then(onDone);
    });
  };
  const stop = (): Promise<void> => {
    if (stopPromise) return stopPromise;
    stopping = true;
    readyReject(timeoutError('native_gateway_core_start_aborted'));
    options.signal?.removeEventListener('abort', abort);
    stopPromise = (async () => {
      if (!exited) child.kill('SIGTERM');
      if (!exited && !await waitExit(graceMs)) {
        child.kill('SIGKILL');
        if (!await waitExit(killWaitMs)) throw timeoutError('native_gateway_core_stop_timeout');
      }
      if (forgetError) throw forgetError;
    })();
    return stopPromise;
  };
  stopForCatch = stop;
  abort = () => { void stop().catch(() => {}); };
  options.signal?.addEventListener('abort', abort, { once: true });
  if (options.signal?.aborted) abort();
  // Some spawn adapters can report a synchronous early exit before listeners.
  if (child.exitCode !== null || child.signalCode !== null) finalizeExit(child.exitCode);

  let startupTimer: NodeJS.Timeout | undefined;
  try {
    await Promise.race([
      readiness,
      new Promise<never>((_resolve, reject) => {
        startupTimer = setTimeout(() => reject(timeoutError('native_gateway_core_ready_timeout')), startupTimeoutMs);
      }),
    ]);
    if (startupTimer) clearTimeout(startupTimer);
    if (stopping || exited) throw timeoutError('native_gateway_core_start_aborted');
    if (!corePid || !recorded) throw timeoutError('native_gateway_core_generation_not_recorded');
    let proofTimer: NodeJS.Timeout | undefined;
    const proofController = new AbortController();
    const proofSignal = options.signal
      ? AbortSignal.any([options.signal, proofController.signal]) : proofController.signal;
    let onProofAbort: () => void = () => {};
    const abortProof = new Promise<never>((_resolve, reject) => {
      proofTimer = setTimeout(() => {
        proofController.abort();
        reject(timeoutError('native_gateway_core_proof_timeout'));
      }, proofTimeoutMs);
      onProofAbort = () => {
        proofController.abort();
        reject(timeoutError('native_gateway_core_start_aborted'));
      };
      options.signal?.addEventListener('abort', onProofAbort, { once: true });
    });
    try {
      await Promise.race([
        options.prove({
          pid: corePid, credential, url: `http://127.0.0.1:${settings.port}`,
          botId: settings.botId, signal: proofSignal,
        }),
        abortProof,
      ]);
    } finally {
      if (proofTimer) clearTimeout(proofTimer);
      proofController.abort();
      if (options.signal) options.signal.removeEventListener('abort', onProofAbort);
    }
    if (stopping || exited) throw timeoutError('native_gateway_core_start_aborted');
    return { stop, credential, pid: corePid, url: `http://127.0.0.1:${settings.port}` };
  } finally {
    if (startupTimer) clearTimeout(startupTimer);
  }
  } catch (error) {
    const failures = [error];
    let cleanupFailed = false;
    try { await (stopForCatch ? stopForCatch() : terminateSpawnedChild(child, graceMs, killWaitMs)); }
    catch (cleanupError) { cleanupFailed = true; failures.push(cleanupError); }
    // A stop timeout (or a failed final cleanup) is not evidence of exit. Keep
    // the exact birth record so the next start can reclaim or reject the child.
    if (recordedForCatch && !cleanupFailed) {
      try { forgetNativeGatewayCoreGeneration(options.generation.file, recordedForCatch); }
      catch (cleanupError) { failures.push(cleanupError); }
    }
    if (failures.length > 1) throw new AggregateError(failures, 'native_gateway_core_start_failed');
    throw error;
  }
}

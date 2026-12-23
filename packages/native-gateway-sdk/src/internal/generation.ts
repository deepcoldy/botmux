import { randomBytes } from 'node:crypto';
import { unlinkSync } from 'node:fs';
import { isAbsolute, join } from 'node:path';
import { NativeGatewayAuthorityCommitError, readAuthorityFile, writeAuthorityFileAtomic } from './authority-file.js';
import {
  inspectNativeGatewayProcess,
  isLegacyNativeGatewayLocalTimeIdentity,
  nativeGatewayProcessRuntime,
  signalAttestedNativeGatewayProcess,
  type NativeGatewayProcessAttestation,
  type NativeGatewayProcessBirth,
  type NativeGatewayProcessRuntime,
} from './process.js';

const RECORD_MAX_BYTES = 64 * 1024;
const SAFE_ID_RE = /^[A-Za-z0-9._-]{1,128}$/;
const BOT_ID_RE = /^local_[A-Za-z0-9._-]{1,120}$/;
const GENERATION_ID_RE = /^[A-Za-z0-9_-]{22}$/;

export interface NativeGatewayCoreGeneration {
  version: 1;
  configId: string;
  gateway: NativeGatewayProcessBirth;
  core: NativeGatewayProcessBirth;
  coreBotId: string;
  port: number;
  stateDir: string;
  spawnedAt: number;
  /** Present on new records; absent only in legacy DingTalk/WeCom records. */
  generationId?: string;
}

export class NativeGatewayCoreReclaimError extends Error {
  override readonly name = 'NativeGatewayCoreReclaimError';
  constructor(readonly code: string) {
    super(code);
  }
}

export class NativeGatewayCoreGenerationCommitError extends NativeGatewayCoreReclaimError {
  constructor(readonly generation: NativeGatewayCoreGeneration) {
    super('native_gateway_core_generation_durability_unconfirmed');
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

function exactKeys(value: Record<string, unknown>, required: readonly string[], optional: readonly string[] = []): boolean {
  const keys = Object.keys(value);
  return required.every(key => Object.hasOwn(value, key))
    && keys.every(key => required.includes(key) || optional.includes(key));
}

function validBirth(value: unknown): value is NativeGatewayProcessBirth {
  if (!isRecord(value) || !exactKeys(value, ['pid', 'processStart'], ['pidNamespace'])) return false;
  return Number.isSafeInteger(value.pid) && (value.pid as number) > 1
    && typeof value.processStart === 'string' && value.processStart.length > 0 && value.processStart.length <= 512
    && (value.pidNamespace === undefined || (typeof value.pidNamespace === 'string'
      && value.pidNamespace.length > 0 && value.pidNamespace.length <= 256));
}

function validStateDir(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= 4096
    && !value.includes('\0') && isAbsolute(value);
}

function validateGeneration(value: unknown): NativeGatewayCoreGeneration {
  if (!isRecord(value) || !exactKeys(value,
    ['version', 'configId', 'gateway', 'core', 'coreBotId', 'port', 'stateDir', 'spawnedAt'], ['generationId'])
    || value.version !== 1 || typeof value.configId !== 'string' || !SAFE_ID_RE.test(value.configId)
    || !validBirth(value.gateway) || !validBirth(value.core)
    || typeof value.coreBotId !== 'string' || !BOT_ID_RE.test(value.coreBotId)
    || !Number.isSafeInteger(value.port) || (value.port as number) < 1 || (value.port as number) > 65_535
    || !validStateDir(value.stateDir)
    || !Number.isSafeInteger(value.spawnedAt) || (value.spawnedAt as number) < 0
    || (value.generationId !== undefined && (typeof value.generationId !== 'string'
      || !GENERATION_ID_RE.test(value.generationId)))) {
    throw new NativeGatewayCoreReclaimError('invalid_native_gateway_core_generation');
  }
  return value as unknown as NativeGatewayCoreGeneration;
}

function validGenerationFile(file: string): void {
  if (!file || file.length > 4096 || file.includes('\0') || !isAbsolute(file)) {
    throw new NativeGatewayCoreReclaimError('invalid_native_gateway_core_generation_file');
  }
}

export function validateNativeGatewayCoreGenerationLocation(file: string, configId: string): void {
  validGenerationFile(file);
  if (!SAFE_ID_RE.test(configId)) {
    throw new NativeGatewayCoreReclaimError('invalid_native_gateway_core_generation');
  }
}

/** `<botRoot>/managed-core-<configId>.json`, with no path-segment injection. */
export function nativeGatewayCoreGenerationFile(botRoot: string, configId: string): string {
  if (!validStateDir(botRoot) || !SAFE_ID_RE.test(configId)) {
    throw new NativeGatewayCoreReclaimError('invalid_native_gateway_core_generation_file');
  }
  return join(botRoot, `managed-core-${configId}.json`);
}

export function readNativeGatewayCoreGeneration(file: string): NativeGatewayCoreGeneration | undefined {
  validGenerationFile(file);
  try {
    return validateGeneration(JSON.parse(readAuthorityFile(file, RECORD_MAX_BYTES)));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    if (error instanceof NativeGatewayCoreReclaimError) throw error;
    throw new NativeGatewayCoreReclaimError('native_gateway_core_generation_unavailable');
  }
}

function birthOf(pid: number, runtime: NativeGatewayProcessRuntime): NativeGatewayProcessBirth | undefined {
  const processStart = runtime.readIdentity(pid);
  if (!processStart) return undefined;
  const pidNamespace = runtime.readPidNamespace(pid);
  return { pid, processStart, ...(pidNamespace ? { pidNamespace } : {}) };
}

/** Persist both gateway and core birth before a start can be reported successful. */
export function recordNativeGatewayCoreGeneration(input: {
  file: string;
  configId: string;
  corePid: number;
  coreBotId: string;
  port: number;
  stateDir: string;
  runtime?: NativeGatewayProcessRuntime;
  now?: () => number;
  /** Directory-durability adapter; production uses the host fsync implementation. */
  directorySync?: (file: string) => void;
}): NativeGatewayCoreGeneration | undefined {
  validateNativeGatewayCoreGenerationLocation(input.file, input.configId);
  const runtime = input.runtime ?? nativeGatewayProcessRuntime;
  const gateway = birthOf(process.pid, runtime);
  const core = birthOf(input.corePid, runtime);
  if (!gateway || !core) return undefined;
  const record = validateGeneration({
    version: 1,
    configId: input.configId,
    gateway,
    core,
    coreBotId: input.coreBotId,
    port: input.port,
    stateDir: input.stateDir,
    spawnedAt: (input.now ?? Date.now)(),
    generationId: randomBytes(16).toString('base64url'),
  });
  try {
    writeAuthorityFileAtomic(input.file, JSON.stringify(record), input.directorySync);
    return record;
  } catch (error) {
    if (error instanceof NativeGatewayAuthorityCommitError) {
      throw new NativeGatewayCoreGenerationCommitError(record);
    }
    return undefined;
  }
}

/** Delete only the exact generation; a newer record with the same PID survives. */
export function forgetNativeGatewayCoreGeneration(
  file: string,
  expected: NativeGatewayCoreGeneration,
): void {
  const record = readNativeGatewayCoreGeneration(file);
  if (!record || record.configId !== expected.configId
    || record.core.pid !== expected.core.pid || record.core.processStart !== expected.core.processStart
    || record.generationId !== expected.generationId) return;
  try { unlinkSync(file); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
      throw new NativeGatewayCoreReclaimError('native_gateway_core_generation_cleanup_failed');
    }
  }
}

/** `node|bun <build>/index-core-only.{js,ts}` or `<binary> __core-only`. */
export function isNativeGatewayCoreOnlyCommandLine(commandLine: string): boolean {
  return /(?:^|[\s"'])__core-only(?:$|[\s"'])/.test(commandLine)
    || /(?:^|[\s"'\\/])index-core-only\.(?:js|ts)(?:$|[\s"'])/.test(commandLine);
}

interface CoreDescriptor { pid?: unknown; processStartIdentity?: unknown; ipcPort?: unknown }
function readCoreDescriptor(stateDir: string, coreBotId: string): CoreDescriptor | undefined {
  try {
    const value: unknown = JSON.parse(readAuthorityFile(
      join(stateDir, 'dashboard-daemons', `${coreBotId}.json`), RECORD_MAX_BYTES,
    ));
    return isRecord(value) ? value : undefined;
  } catch {
    // Compatibility: a missing/unreadable/corrupt descriptor is not standalone
    // kill authority and does not erase the stronger configId+birth checks.
    return undefined;
  }
}

function isGone(target: NativeGatewayProcessAttestation, runtime: NativeGatewayProcessRuntime): boolean {
  if (!runtime.pidExists(target.pid)) return true;
  const current = runtime.readIdentity(target.pid, target.processStart);
  // A stable, different birth proves PID reuse. Legacy local-time lstart can
  // change with the host timezone, so it is NOT death evidence either.
  if (current && current !== target.processStart) return !isLegacyNativeGatewayLocalTimeIdentity(target.processStart);
  return runtime.isZombie(target.pid);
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

async function waitGone(
  target: NativeGatewayProcessAttestation,
  timeoutMs: number,
  pollMs: number,
  runtime: NativeGatewayProcessRuntime,
  signal?: AbortSignal,
): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    if (signal?.aborted) throw new NativeGatewayCoreReclaimError('native_gateway_core_start_aborted');
    if (isGone(target, runtime)) return true;
    if (Date.now() >= deadline) return false;
    await pause(Math.min(pollMs, Math.max(1, deadline - Date.now())), signal);
  }
}

export interface ReclaimNativeGatewayCoreOptions {
  file: string;
  configId: string;
  graceMs: number;
  killWaitMs: number;
  signal?: AbortSignal;
  runtime?: NativeGatewayProcessRuntime;
  pollMs?: number;
  log?: (line: string) => void;
}

/** Reclaim only the exact orphan recorded for this configuration and lock scope. */
export async function reclaimNativeGatewayCoreGeneration(
  options: ReclaimNativeGatewayCoreOptions,
): Promise<'none' | 'stale' | 'reclaimed'> {
  const runtime = options.runtime ?? nativeGatewayProcessRuntime;
  const assertNotAborted = () => {
    if (options.signal?.aborted) throw new NativeGatewayCoreReclaimError('native_gateway_core_start_aborted');
  };
  assertNotAborted();
  validateNativeGatewayCoreGenerationLocation(options.file, options.configId);
  const record = readNativeGatewayCoreGeneration(options.file);
  if (!record) return 'none';
  if (record.configId !== options.configId) {
    throw new NativeGatewayCoreReclaimError('native_gateway_core_generation_config_mismatch');
  }
  const gateway = inspectNativeGatewayProcess(record.gateway, () => true, runtime, false);
  if (gateway.status === 'exact') {
    throw new NativeGatewayCoreReclaimError('native_gateway_core_previous_gateway_alive');
  }
  if (gateway.status === 'unverifiable') {
    throw new NativeGatewayCoreReclaimError('native_gateway_core_previous_gateway_unverifiable');
  }
  const core = inspectNativeGatewayProcess(
    record.core, isNativeGatewayCoreOnlyCommandLine, runtime, true,
  );
  if (core.status === 'stale') {
    forgetNativeGatewayCoreGeneration(options.file, record);
    return 'stale';
  }
  if (core.status === 'unverifiable') {
    throw new NativeGatewayCoreReclaimError('native_gateway_core_unverifiable');
  }
  const descriptor = readCoreDescriptor(record.stateDir, record.coreBotId);
  if (descriptor && descriptor.pid === record.core.pid) {
    const start = runtime.readDescriptorIdentity(record.core.pid);
    if (!start || start !== descriptor.processStartIdentity || descriptor.ipcPort !== record.port) {
      throw new NativeGatewayCoreReclaimError('native_gateway_core_descriptor_mismatch');
    }
  }
  const attestation = core.attestation;
  options.log?.('reclaiming_previous_native_gateway_core');
  const terminated = signalAttestedNativeGatewayProcess(attestation, 'SIGTERM', runtime, assertNotAborted);
  if (terminated === 'unverifiable') {
    throw new NativeGatewayCoreReclaimError('native_gateway_core_unverifiable');
  }
  if (terminated === 'stale') {
    forgetNativeGatewayCoreGeneration(options.file, record);
    return 'stale';
  }
  const pollMs = options.pollMs ?? 200;
  if (!await waitGone(attestation, options.graceMs, pollMs, runtime, options.signal)) {
    options.log?.('previous_native_gateway_core_grace_expired');
    const killed = signalAttestedNativeGatewayProcess(attestation, 'SIGKILL', runtime, assertNotAborted);
    if (killed === 'unverifiable') {
      throw new NativeGatewayCoreReclaimError('native_gateway_core_unverifiable');
    }
    if (!await waitGone(attestation, options.killWaitMs, pollMs, runtime, options.signal)) {
      throw new NativeGatewayCoreReclaimError('native_gateway_core_reclaim_timeout');
    }
  }
  forgetNativeGatewayCoreGeneration(options.file, record);
  options.log?.('previous_native_gateway_core_reclaimed');
  return 'reclaimed';
}

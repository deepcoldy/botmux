import { spawn } from 'node:child_process';
import { statSync } from 'node:fs';
import { isAbsolute } from 'node:path';

/** A daemon-authenticated person. The authorizer never receives an identity
 * supplied by the model or by card action.value. */
export interface ExternalActor {
  larkAppId: string;
  openId: string;
}

export type ExternalAuthorizationBegin =
  | { kind: 'url'; url: string; expiresAt: string }
  | { kind: 'not_needed' }
  | { kind: 'unavailable'; reason: 'start_failed' | 'expired' | 'unavailable' };

export interface ExternalActorAuthorizer {
  begin(person: ExternalActor): Promise<ExternalAuthorizationBegin>;
  /** valid: the actor may proceed; missing: authorization is still required;
   * undefined: the check was inconclusive and must never fail open. */
  check(person: ExternalActor): Promise<'valid' | 'missing' | undefined>;
}

export interface ExternalActorAuthorizationConfig {
  enabled: true;
  /** Absolute path to a trusted host executable implementing the NDJSON protocol. */
  command: string;
  beginTimeoutMs?: number;
  checkTimeoutMs?: number;
  pollIntervalMs?: number;
  waitTimeoutMs?: number;
}

export const EXTERNAL_AUTHORIZATION_PROTOCOL = 'botmux.external-actor-authorization.v1';

const DEFAULT_BEGIN_TIMEOUT_MS = 15_000;
const DEFAULT_CHECK_TIMEOUT_MS = 5_000;
const MIN_TIMEOUT_MS = 100;
const MAX_TIMEOUT_MS = 60_000;
const MAX_WAIT_MS = 7 * 24 * 60 * 60_000;
const MIN_WAIT_MS = 1_000;
const MIN_POLL_MS = 250;
const MAX_POLL_MS = 60_000;

function boundedInteger(
  value: unknown,
  field: string,
  fallback: number,
  min: number,
  max: number,
): number {
  if (value === undefined) return fallback;
  if (!Number.isSafeInteger(value) || Number(value) < min || Number(value) > max) {
    throw new Error(`${field} must be an integer between ${min} and ${max}`);
  }
  return Number(value);
}

function executableFile(command: string): boolean {
  if (!isAbsolute(command)) return false;
  try {
    const stat = statSync(command);
    return stat.isFile() && (process.platform === 'win32' || (stat.mode & 0o111) !== 0);
  } catch {
    return false;
  }
}

/** Missing means OFF. Malformed configured input throws: silently disabling a
 * credential boundary would make an operator believe it was still enforced. */
export function parseExternalActorAuthorizationConfig(
  raw: unknown,
): ExternalActorAuthorizationConfig | undefined {
  if (raw === undefined || raw === null || raw === false) return undefined;
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error('externalActorAuthorization must be an object');
  }
  const value = raw as Record<string, unknown>;
  if (value.enabled === false) return undefined;
  if (value.enabled !== true) throw new Error('externalActorAuthorization.enabled must be true or false');
  const configuredCommand = value.command;
  if (typeof configuredCommand !== 'string' || !executableFile(configuredCommand)) {
    throw new Error('externalActorAuthorization.command must be an absolute executable regular file');
  }
  return {
    enabled: true,
    command: configuredCommand,
    beginTimeoutMs: boundedInteger(value.beginTimeoutMs, 'externalActorAuthorization.beginTimeoutMs', DEFAULT_BEGIN_TIMEOUT_MS, MIN_TIMEOUT_MS, MAX_TIMEOUT_MS),
    checkTimeoutMs: boundedInteger(value.checkTimeoutMs, 'externalActorAuthorization.checkTimeoutMs', DEFAULT_CHECK_TIMEOUT_MS, MIN_TIMEOUT_MS, MAX_TIMEOUT_MS),
    pollIntervalMs: boundedInteger(value.pollIntervalMs, 'externalActorAuthorization.pollIntervalMs', 5_000, MIN_POLL_MS, MAX_POLL_MS),
    waitTimeoutMs: boundedInteger(value.waitTimeoutMs, 'externalActorAuthorization.waitTimeoutMs', 24 * 60 * 60_000, MIN_WAIT_MS, MAX_WAIT_MS),
  };
}

const overrides = new Map<string, ExternalActorAuthorizer>();

/** Registration is itself opt-in. The returned unregister function only removes
 * the exact registration, so an old owner cannot unregister its replacement. */
export function registerExternalActorAuthorizer(
  larkAppId: string,
  authorizer: ExternalActorAuthorizer,
): () => void {
  overrides.set(larkAppId, authorizer);
  return () => {
    if (overrides.get(larkAppId) === authorizer) overrides.delete(larkAppId);
  };
}

interface CommandResult {
  code: number | null;
  stdout: string;
  timedOut: boolean;
}

async function runAuthorizer(
  command: string,
  args: string[],
  timeoutMs: number,
): Promise<CommandResult> {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, {
      stdio: ['ignore', 'pipe', 'ignore'],
      detached: process.platform !== 'win32',
    });
    let stdout = '';
    let settled = false;
    let timedOut = false;
    let killTimer: NodeJS.Timeout | undefined;
    const finish = (fn: () => void) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (killTimer) clearTimeout(killTimer);
      fn();
    };
    const kill = (signal: NodeJS.Signals) => {
      try {
        if (process.platform !== 'win32' && child.pid) process.kill(-child.pid, signal);
        else child.kill(signal);
      } catch { /* already exited */ }
    };
    const timer = setTimeout(() => {
      timedOut = true;
      kill('SIGTERM');
      killTimer = setTimeout(() => {
        kill('SIGKILL');
        // A descendant that escaped the process group may still hold stdout.
        // Timeout settlement must not wait for that descendant's pipe EOF.
        child.stdout.destroy();
        finish(() => resolve({ code: null, stdout, timedOut: true }));
      }, 250);
      killTimer.unref?.();
    }, timeoutMs);
    timer.unref?.();
    child.once('error', error => finish(() => reject(error)));
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', chunk => {
      stdout += chunk;
      if (Buffer.byteLength(stdout, 'utf8') > 8 * 1024) {
        kill('SIGKILL');
        finish(() => reject(new Error('external authorizer output exceeded 8 KiB')));
      }
    });
    child.once('close', code => finish(() => resolve({ code, stdout, timedOut })));
  });
}

function parseResponse(result: CommandResult): Record<string, unknown> | undefined {
  if (result.timedOut || result.code !== 0) return undefined;
  const lines = result.stdout.split('\n').map(line => line.trim()).filter(Boolean);
  if (lines.length !== 1) return undefined;
  try {
    const value = JSON.parse(lines[0]);
    if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
    if (value.schema !== EXTERNAL_AUTHORIZATION_PROTOCOL) return undefined;
    return value as Record<string, unknown>;
  } catch {
    return undefined;
  }
}

function httpsUrl(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  try {
    const url = new URL(value);
    return url.protocol === 'https:' && url.username === '' && url.password === '' ? url.toString() : undefined;
  } catch {
    return undefined;
  }
}

function expiresAt(value: unknown): string | undefined {
  if (value === undefined) return new Date(Date.now() + 10 * 60_000).toISOString();
  if (!Number.isSafeInteger(value) || Number(value) <= 0 || Number(value) > 24 * 60 * 60) return undefined;
  return new Date(Date.now() + Number(value) * 1000).toISOString();
}

function unavailable(response: Record<string, unknown> | undefined): ExternalAuthorizationBegin {
  if (response?.status === 'expired') return { kind: 'unavailable', reason: 'expired' };
  if (response?.status === 'failed') return { kind: 'unavailable', reason: 'start_failed' };
  return { kind: 'unavailable', reason: 'unavailable' };
}

export function createCommandExternalActorAuthorizer(
  config: Pick<ExternalActorAuthorizationConfig, 'command' | 'beginTimeoutMs' | 'checkTimeoutMs'>,
): ExternalActorAuthorizer {
  const args = (person: ExternalActor, checkOnly: boolean) => [
    '--app-id', person.larkAppId,
    '--open-id', person.openId,
    ...(checkOnly ? ['--check-only'] : []),
  ];
  return {
    async begin(person) {
      let response: Record<string, unknown> | undefined;
      try {
        response = parseResponse(await runAuthorizer(config.command, args(person, false), config.beginTimeoutMs ?? DEFAULT_BEGIN_TIMEOUT_MS));
      } catch {
        return { kind: 'unavailable', reason: 'unavailable' };
      }
      if (response?.status === 'success') return { kind: 'not_needed' };
      if (response?.status !== 'pending') return unavailable(response);
      const url = httpsUrl(response.verificationUrl);
      const expiry = expiresAt(response.expiresIn);
      return url && expiry ? { kind: 'url', url, expiresAt: expiry } : unavailable(undefined);
    },
    async check(person) {
      try {
        const response = parseResponse(await runAuthorizer(config.command, args(person, true), config.checkTimeoutMs ?? DEFAULT_CHECK_TIMEOUT_MS));
        if (response?.status === 'success' || response?.status === 'complete') return 'valid';
        if (response?.status === 'not_authorized' || response?.status === 'expired') return 'missing';
        return undefined;
      } catch {
        return undefined;
      }
    },
  };
}

const commandCache = new Map<string, ExternalActorAuthorizer>();

export function externalActorAuthorizerFor(
  larkAppId: string,
  config: ExternalActorAuthorizationConfig | undefined,
): ExternalActorAuthorizer | undefined {
  const override = overrides.get(larkAppId);
  if (override) return override;
  if (!config) return undefined;
  const key = JSON.stringify([larkAppId, config.command, config.beginTimeoutMs, config.checkTimeoutMs]);
  let authorizer = commandCache.get(key);
  if (!authorizer) {
    authorizer = createCommandExternalActorAuthorizer(config);
    commandCache.set(key, authorizer);
  }
  return authorizer;
}

export function externalActorAuthorizationPollMs(config: ExternalActorAuthorizationConfig | undefined): number {
  return config?.pollIntervalMs ?? 5_000;
}

export function externalActorAuthorizationWaitMs(config: ExternalActorAuthorizationConfig | undefined): number {
  return config?.waitTimeoutMs ?? 24 * 60 * 60_000;
}

/**
 * Runtime credentials for the hosted Lark transport.
 *
 * A hosted bot never needs its Feishu app secret. The per-bot hosted credential
 * (hbt) authorizes only the selected platform proxy and is read lazily from a
 * 0600 file or an in-memory provider. Neither this module nor its errors include
 * credential contents.
 */
import {
  closeSync,
  constants as fsConstants,
  fstatSync,
  lstatSync,
  openSync,
  readFileSync,
} from 'node:fs';
import { isAbsolute } from 'node:path';

export interface HostedCredential {
  hbt: string;
  hostedBotId?: string;
  /** File providers may carry the current runtime fence as a fallback. */
  generation?: number | string;
  incarnation?: number | string;
}

export interface HostedGenerationState {
  generation: number | string;
  incarnation: number | string;
}

export type HostedCredentialProvider = () => HostedCredential | Promise<HostedCredential>;
export type HostedGenerationProvider = () => HostedGenerationState | Promise<HostedGenerationState>;

function requiredToken(value: unknown, field: string): string {
  if (typeof value !== 'string' || value.length === 0 || /[\s\p{Cc}]/u.test(value)) {
    throw new Error(`Hosted credential ${field} must be a non-empty token without whitespace`);
  }
  return value;
}

function optionalToken(value: unknown, field: string): string | undefined {
  return value === undefined ? undefined : requiredToken(value, field);
}

/**
 * Normalize a hosted runtime fence (`generation` / `incarnation`) to its
 * canonical positive safe integer. Accepts positive safe integers or canonical
 * base-10 strings (`^[1-9][0-9]*$`) within `Number.MAX_SAFE_INTEGER`.
 */
export function normalizeHostedFenceNumber(value: unknown, field = 'fence'): number {
  if (typeof value === 'number') {
    if (!Number.isSafeInteger(value) || value <= 0) {
      throw new Error(`Hosted credential ${field} must be a positive safe integer`);
    }
    return value;
  }
  if (typeof value === 'string' && /^[1-9][0-9]*$/.test(value)) {
    const parsed = Number(value);
    if (!Number.isSafeInteger(parsed)) {
      throw new Error(`Hosted credential ${field} exceeds the safe integer range`);
    }
    return parsed;
  }
  throw new Error(`Hosted credential ${field} must be a positive safe integer`);
}

/**
 * Compare two hosted runtime fences by canonical positive safe integer value.
 * Returns false whenever either operand is not a valid positive safe integer fence.
 */
export function hostedFenceEquals(left: unknown, right: unknown): boolean {
  try {
    return normalizeHostedFenceNumber(left) === normalizeHostedFenceNumber(right);
  } catch {
    return false;
  }
}

function optionalFence(value: unknown, field: string): number | undefined {
  if (value === undefined) return undefined;
  return normalizeHostedFenceNumber(value, field);
}

/** Validate and copy provider output so malformed values never reach a header. */
export function normalizeHostedCredential(value: unknown): HostedCredential {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error('Hosted credential provider must return an object');
  }
  const input = value as Record<string, unknown>;
  return {
    hbt: requiredToken(input.hbt, 'hbt'),
    hostedBotId: optionalToken(input.hostedBotId, 'hostedBotId'),
    generation: optionalFence(input.generation, 'generation'),
    incarnation: optionalFence(input.incarnation, 'incarnation'),
  };
}

export function normalizeHostedGenerationState(value: unknown): HostedGenerationState {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error('Hosted generation provider must return an object');
  }
  const input = value as Record<string, unknown>;
  const generation = optionalFence(input.generation, 'generation');
  const incarnation = optionalFence(input.incarnation, 'incarnation');
  if (generation === undefined || incarnation === undefined) {
    throw new Error('Hosted generation and incarnation are required');
  }
  return { generation, incarnation };
}

export interface HostedRequestIdentity {
  credential: HostedCredential;
  generation: HostedGenerationState;
  hostedBotId: string;
}

/** Resolve one consistent credential + runtime-fence snapshot for a hosted
 * platform OAuth request. This uses the same normalizers and precedence rules as
 * the SDK adapter, so every call observes current file rotation/fence updates. */
export async function resolveHostedRequestIdentity(options: {
  credentialProvider: HostedCredentialProvider;
  generationProvider?: HostedGenerationProvider;
  hostedBotId?: string;
}): Promise<HostedRequestIdentity> {
  const credential = normalizeHostedCredential(await options.credentialProvider());
  const hostedBotId = options.hostedBotId ?? credential.hostedBotId;
  if (!hostedBotId) throw new Error('Hosted bot id is not configured');
  if (options.hostedBotId && credential.hostedBotId && options.hostedBotId !== credential.hostedBotId) {
    throw new Error('Hosted bot id does not match credentialRef');
  }
  const generation = options.generationProvider
    ? normalizeHostedGenerationState(await options.generationProvider())
    : normalizeHostedGenerationState(credential);
  return { credential, generation, hostedBotId };
}

export function assertHostedCredentialRef(value: unknown): string {
  if (typeof value !== 'string' || !value.trim() || !isAbsolute(value)) {
    throw new Error('larkTransport.credentialRef must be an absolute file path');
  }
  if (/[\p{Cc}]/u.test(value)) {
    throw new Error('larkTransport.credentialRef must not contain control characters');
  }
  return value;
}

/**
 * Read one credential snapshot. O_NOFOLLOW plus an inode comparison prevents a
 * symlink from being substituted during the open; fstat checks the object that
 * is actually read. The file must be a regular, exactly-0600 file.
 */
function readCredentialFile(path: string): HostedCredential {
  let fd: number | undefined;
  try {
    const before = lstatSync(path, { throwIfNoEntry: true });
    if (!before.isFile() || before.isSymbolicLink()) {
      throw new Error('Hosted credentialRef must name a regular file, not a symlink');
    }
    fd = openSync(path, fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0));
    const opened = fstatSync(fd);
    if (!opened.isFile() || opened.dev !== before.dev || opened.ino !== before.ino) {
      throw new Error('Hosted credentialRef changed while it was being opened');
    }
    if ((opened.mode & 0o777) !== 0o600) {
      throw new Error('Hosted credentialRef file permissions must be exactly 0600');
    }
    const text = readFileSync(fd, 'utf8');
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      throw new Error('Hosted credentialRef must contain valid JSON');
    }
    return normalizeHostedCredential(parsed);
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

/**
 * File snapshots are deliberately re-read for each token/business request.
 * Rotation and runtime-fence updates therefore cannot remain pinned in an SDK
 * cache or a process-global credential singleton.
 */
export function createHostedFileCredentialProvider(credentialRef: string): HostedCredentialProvider {
  const path = assertHostedCredentialRef(credentialRef);
  return () => readCredentialFile(path);
}

/**
 * Run the exact local snapshot validation the runtime file provider performs
 * on its first request (absolute path, regular non-symlink file, mode 0600,
 * valid JSON and required fields) without returning the credential. Used by
 * fleet preflight so a missing/unreadable local file is a deterministic config
 * error instead of being misclassified as a transient network failure.
 *
 * The thrown message is generic: the underlying Node error may contain the
 * absolute path and must not be propagated into logs or the user-facing list.
 */
export function assertHostedCredentialFileReady(credentialRef: string): void {
  try {
    createHostedFileCredentialProvider(credentialRef)();
  } catch {
    throw new Error('hosted credential file is missing, unreadable, not a regular 0600 file, or has invalid JSON/fields');
  }
}

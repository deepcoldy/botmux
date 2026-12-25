import { readPlatformBinding } from './binding.js';
import { withHardTimeout } from './credential-grant-client.js';
import { getJson } from './platform-http.js';

export const PLATFORM_OWNER_BASE_PATH = '/v1/machine/owner';
export const PLATFORM_OWNER_SESSIONS_PATH = `${PLATFORM_OWNER_BASE_PATH}/sessions`;
export const PLATFORM_OWNER_READ_MAX_BYTES = 2 * 1024 * 1024;
const SAFE_ERROR_RE = /^[a-z][a-z0-9_:-]{0,127}$/;

export type StewardPlatformReadError =
  | 'platform_unbound'
  | 'platform_endpoint_unsupported'
  | 'platform_forbidden'
  | 'platform_unavailable'
  | 'platform_response_too_large'
  | 'platform_invalid_response'
  | 'session_not_found'
  | 'machine_not_found';

export type StewardPlatformReadResult<T> =
  | { ok: true; value: T }
  | { ok: false; code: StewardPlatformReadError; status?: number };

export interface StewardPlatformMachineSessions {
  machineId: string;
  machineName?: string;
  online: boolean;
  error?: string;
  sessions: unknown[];
}

export interface StewardPlatformReadOptions {
  binding?: { platformUrl: string; machineToken: string; machineId: string } | null;
  timeoutMs?: number;
  signal?: AbortSignal;
  http?: { get: typeof getJson };
}

function failure(code: StewardPlatformReadError, status?: number): { ok: false; code: StewardPlatformReadError; status?: number } {
  return { ok: false, code, ...(status !== undefined ? { status } : {}) };
}

function safeError(json: unknown): string | undefined {
  const value = json && typeof json === 'object' && !Array.isArray(json)
    ? (json as Record<string, unknown>).error
    : undefined;
  return typeof value === 'string' && SAFE_ERROR_RE.test(value) ? value : undefined;
}

function classify(status: number, json: unknown): StewardPlatformReadResult<never> {
  const error = safeError(json);
  if (status === 404 && error === 'session_not_found') return failure('session_not_found', status);
  if (status === 404 && error === 'machine_not_found') return failure('machine_not_found', status);
  if (status === 404 || status === 405 || status === 501) return failure('platform_endpoint_unsupported', status);
  if (status === 401 || status === 403) return failure('platform_forbidden', status);
  return failure('platform_unavailable', status);
}

async function read(
  path: string,
  options: StewardPlatformReadOptions,
): Promise<StewardPlatformReadResult<Record<string, unknown>>> {
  let binding: StewardPlatformReadOptions['binding'];
  try { binding = options.binding === undefined ? readPlatformBinding() : options.binding; }
  catch { return failure('platform_unavailable'); }
  if (!binding?.machineToken) return failure('platform_unbound');
  let url: string;
  try {
    const base = new URL(binding.platformUrl);
    if ((base.protocol !== 'https:' && base.protocol !== 'http:') || !base.host || base.username || base.password) throw new Error();
    url = `${base.origin}${path}`;
  } catch { return failure('platform_unavailable'); }
  const timeoutMs = options.timeoutMs ?? 10_000;
  let response: { status: number; json: unknown };
  try {
    response = await withHardTimeout(
      signal => (options.http?.get ?? getJson)(url, {
        headers: { authorization: `Bearer ${binding.machineToken}` },
        timeoutMs,
        freshConnection: true,
        maxResponseBytes: PLATFORM_OWNER_READ_MAX_BYTES,
        signal,
      }),
      timeoutMs,
      options.signal,
    );
  } catch (error) {
    return failure(error instanceof Error && error.message === 'response_too_large'
      ? 'platform_response_too_large'
      : 'platform_unavailable');
  }
  if (response.status < 200 || response.status >= 300) return classify(response.status, response.json);
  if (!response.json || typeof response.json !== 'object' || Array.isArray(response.json)) {
    return failure('platform_invalid_response', response.status);
  }
  return { ok: true, value: response.json as Record<string, unknown> };
}

export function platformOwnerMachineMessagesPath(machineId: string, sessionId: string, limit: number): string {
  return `${PLATFORM_OWNER_BASE_PATH}/machines/${encodeURIComponent(machineId)}/sessions/${encodeURIComponent(sessionId)}/messages?limit=${limit}`;
}

/** Read same-owner machine aggregates. Only the bound machine token is used;
 * no target-machine URL or credential is synthesized from a session row. */
export async function readPlatformOwnerSessions(
  filter: { machineId?: string; botAppId?: string; statuses?: readonly string[]; query?: string } = {},
  options: StewardPlatformReadOptions = {},
): Promise<StewardPlatformReadResult<{ machines: StewardPlatformMachineSessions[] }>> {
  const query = new URLSearchParams();
  if (filter.machineId) query.set('machineId', filter.machineId);
  if (filter.botAppId) query.set('botAppId', filter.botAppId);
  if (filter.statuses?.length) query.set('status', filter.statuses.join(','));
  if (filter.query) query.set('q', filter.query);
  const suffix = query.size ? `?${query.toString()}` : '';
  const result = await read(`${PLATFORM_OWNER_SESSIONS_PATH}${suffix}`, options);
  if (!result.ok) return result;
  if (!Array.isArray(result.value.machines)) return failure('platform_invalid_response');
  const machines: StewardPlatformMachineSessions[] = [];
  for (const raw of result.value.machines) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return failure('platform_invalid_response');
    const rec = raw as Record<string, unknown>;
    if (typeof rec.machineId !== 'string' || !rec.machineId || !Array.isArray(rec.sessions)) {
      return failure('platform_invalid_response');
    }
    machines.push({
      machineId: rec.machineId.slice(0, 200),
      ...(typeof rec.machineName === 'string' && rec.machineName ? { machineName: rec.machineName.slice(0, 160) } : {}),
      online: rec.online === true,
      ...(safeError(rec) ? { error: safeError(rec) } : {}),
      sessions: rec.sessions,
    });
  }
  return { ok: true, value: { machines } };
}

export async function readPlatformOwnerSessionMessages(
  input: { machineId: string; sessionId: string; limit: number },
  options: StewardPlatformReadOptions = {},
): Promise<StewardPlatformReadResult<Record<string, unknown>>> {
  const result = await read(platformOwnerMachineMessagesPath(input.machineId, input.sessionId, input.limit), options);
  if (!result.ok) return result;
  if (!Array.isArray(result.value.messages)) return failure('platform_invalid_response');
  return result;
}

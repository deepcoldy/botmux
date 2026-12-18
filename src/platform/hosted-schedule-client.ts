/**
 * Machine-auth client for scheduled tasks of a platform-hosted Bot.
 *
 * The daemon registers a task once with the TurnAuth of the person's own turn
 * (`register`) and drops the registration when the task is removed (`revoke`).
 *
 * Shape mirrors `credential-request-client.ts`: binding + http are injectable
 * and no call throws.
 */
import { postJson } from './platform-http.js';
import { readPlatformBindingByUrl } from './binding.js';
import { withHardTimeout } from './credential-grant-client.js';

const HOSTED_SCHEDULES_PATH = '/v1/machine/hosted-schedules';
const REQUEST_TIMEOUT_MS = 10_000;

export interface HostedScheduleClientOptions {
  platformUrl: string;
  binding?: { platformUrl: string; machineToken: string } | null;
  timeoutMs?: number;
  http?: { post: typeof postJson };
}

export type HostedScheduleFailure =
  | { ok: false; reason: 'unbound' }
  /** The platform does not have the endpoint (any 404). */
  | { ok: false; reason: 'not_deployed' }
  | { ok: false; reason: 'failed'; detail: string };

/** Register and revoke are one ordered stream per task. In particular, a
 * deletion revoke invoked while a card registration is in flight must reach
 * the platform after that registration, never before it. */
const mutationChains = new Map<string, Promise<void>>();
function serializedMutation<T>(
  req: { appId: string; scheduleId: string },
  opts: HostedScheduleClientOptions,
  fn: () => Promise<T>,
): Promise<T> {
  const platformUrl = (opts.binding?.platformUrl ?? opts.platformUrl).replace(/\/+$/, '');
  const key = JSON.stringify([platformUrl, req.appId, req.scheduleId]);
  const previous = mutationChains.get(key) ?? Promise.resolve();
  const run = previous.then(fn, fn);
  const tail = run.then(() => undefined, () => undefined);
  mutationChains.set(key, tail);
  void tail.then(() => { if (mutationChains.get(key) === tail) mutationChains.delete(key); });
  return run;
}

async function post(
  action: 'register' | 'revoke',
  body: Record<string, unknown>,
  opts: HostedScheduleClientOptions,
): Promise<{ ok: true; json: Record<string, unknown> } | HostedScheduleFailure> {
  try {
    const binding = opts.binding !== undefined ? opts.binding : readPlatformBindingByUrl(opts.platformUrl);
    if (!binding) return { ok: false, reason: 'unbound' };
    const http = opts.http ?? { post: postJson };
    const url = `${binding.platformUrl.replace(/\/+$/, '')}${HOSTED_SCHEDULES_PATH}/${action}`;
    const timeoutMs = opts.timeoutMs ?? REQUEST_TIMEOUT_MS;
    const { status, json } = await withHardTimeout(signal => http.post(url, body, {
      headers: { authorization: `Bearer ${binding.machineToken}` },
      timeoutMs, freshConnection: true, signal,
    }), timeoutMs);
    const rec = (json && typeof json === 'object' ? json : {}) as Record<string, unknown>;
    if (status === 404) return { ok: false, reason: 'not_deployed' };
    if (status < 200 || status >= 300) {
      return { ok: false, reason: 'failed', detail: `http ${status}${typeof rec.error === 'string' ? ` ${rec.error}` : ''}` };
    }
    return { ok: true, json: rec };
  } catch (error) {
    return { ok: false, reason: 'failed', detail: error instanceof Error ? error.message : String(error) };
  }
}

/** Let the task run as the person of `source`, a live turn of this Bot. */
export async function registerHostedSchedule(
  req: { appId: string; scheduleId: string; name?: string; unionId: string; turnProof?: string; turnGrantId: string },
  opts: HostedScheduleClientOptions,
): Promise<{ ok: true } | HostedScheduleFailure> {
  const result = await serializedMutation(req, opts, () => post('register', {
    appId: req.appId,
    scheduleId: req.scheduleId,
    ...(req.name ? { name: Array.from(req.name).slice(0, 200).join('') } : {}),
    unionId: req.unionId,
    ...(req.turnProof !== undefined ? { turnProof: req.turnProof } : {}),
    turnGrantId: req.turnGrantId,
  }, opts));
  if (!result.ok) return result;
  if (result.json.ok !== true || result.json.subjectUnionId !== req.unionId) {
    return { ok: false, reason: 'failed', detail: 'invalid register response' };
  }
  return { ok: true };
}

/** Drop the task's registration. Removing an unknown task succeeds. */
export async function revokeHostedSchedule(
  req: { appId: string; scheduleId: string },
  opts: HostedScheduleClientOptions,
): Promise<{ ok: true } | HostedScheduleFailure> {
  const result = await serializedMutation(req, opts,
    () => post('revoke', { appId: req.appId, scheduleId: req.scheduleId }, opts));
  return result.ok ? { ok: true } : result;
}

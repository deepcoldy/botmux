/**
 * Machine-auth client for scheduled tasks of a platform-hosted Bot.
 *
 * A hosted Bot's credential grant needs a platform TurnAuth for the turn. A
 * scheduled fire has no inbound event to carry one, so the daemon registers the
 * task once with the TurnAuth of the person's own turn (`register`), asks the
 * platform for a fresh TurnAuth on every fire (`turn`), and drops the
 * registration when the task is removed (`revoke`).
 *
 * Shape mirrors `credential-request-client.ts`: binding + http are injectable
 * and no call throws.
 */
import { postJson } from './platform-http.js';
import { readPlatformBindingByUrl } from './binding.js';
import { withHardTimeout } from './credential-grant-client.js';

export const HOSTED_SCHEDULE_FIRE_EVENT_TYPE = 'botmux.schedule.fire';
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
  /** The task is not registered to run as this person (never, or revoked). */
  | { ok: false; reason: 'unregistered' }
  | { ok: false; reason: 'failed'; detail: string };

export interface HostedScheduleTurn {
  turnProof: string;
  turnGrantId: string;
  expiresAt: number;
}

/** Register and revoke are one ordered stream per task. In particular, a
 * deletion revoke invoked while a card registration is in flight must reach
 * the platform after that registration, never before it. Turn acquisition is
 * deliberately outside this queue and remains fail-closed on its own. */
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
  action: 'register' | 'turn' | 'revoke',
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
    if (status === 403 && rec.error === 'hosted_schedule_unregistered') return { ok: false, reason: 'unregistered' };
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

/** Obtain the platform TurnAuth of one fire. A retry of the same fire returns the same TurnAuth. */
export async function acquireHostedScheduleTurn(
  req: { appId: string; scheduleId: string; fireId: string; unionId: string },
  opts: HostedScheduleClientOptions,
): Promise<({ ok: true } & HostedScheduleTurn) | HostedScheduleFailure> {
  const result = await post('turn', {
    appId: req.appId, scheduleId: req.scheduleId, fireId: req.fireId, unionId: req.unionId,
  }, opts);
  if (!result.ok) return result;
  const { turnProof, turnGrantId, expiresAt } = result.json;
  if (typeof turnProof !== 'string' || turnProof.length === 0 || turnProof.length > 16 * 1024
    || typeof turnGrantId !== 'string' || !/^[A-Za-z0-9_-]{16,200}$/.test(turnGrantId)
    || typeof expiresAt !== 'number' || !Number.isSafeInteger(expiresAt) || expiresAt <= 0) {
    return { ok: false, reason: 'failed', detail: 'invalid turn response' };
  }
  return { ok: true, turnProof, turnGrantId, expiresAt };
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

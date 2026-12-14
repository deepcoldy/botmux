import { createHash } from 'node:crypto';
import { existsSync, lstatSync, mkdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { atomicWriteFileSync } from '../utils/atomic-write.js';
import { withFileLockSync } from '../utils/file-lock.js';
import { turnSendLedgerSessionDir } from './turn-send-ledger.js';
import { normalizeScheduleResultDelivery, type ScheduleResultDelivery } from '../core/schedule-result-targets.js';

export interface ScheduleResultRouteKey { sessionId: string; larkAppId: string; turnId: string }

/** Separate from the CLI-writable delivery ledger: only the host writes routes. */
export function scheduleResultRouteDirectory(dataDir: string, sessionId: string): string {
  turnSendLedgerSessionDir(dataDir, sessionId); // Reuse the validated session-id alphabet.
  return join(dataDir, 'schedule-result-routes', sessionId);
}

function routePath(dataDir: string, key: ScheduleResultRouteKey): string {
  const digest = createHash('sha256').update(JSON.stringify([key.larkAppId, key.turnId])).digest('hex').slice(0, 32);
  return join(scheduleResultRouteDirectory(dataDir, key.sessionId), `result-route-${digest}.json`);
}

/** Output routing evidence outlives the bounded session run cache. It grants no
 * execution authority: the ordinary exact-turn provider fence still applies. */
export function readScheduleResultRoute(dataDir: string, key: ScheduleResultRouteKey): ScheduleResultDelivery | null | undefined {
  const path = routePath(dataDir, key);
  if (!existsSync(path)) return undefined;
  for (const directory of [dirname(dirname(path)), dirname(path)]) {
    if (!lstatSync(directory).isDirectory() || lstatSync(directory).isSymbolicLink()) throw new Error('invalid_schedule_result_route_directory');
  }
  const stat = lstatSync(path);
  if (!stat.isFile() || stat.isSymbolicLink()) throw new Error('invalid_schedule_result_route');
  const raw = JSON.parse(readFileSync(path, 'utf8'));
  if (raw.larkAppId !== key.larkAppId || raw.sessionId !== key.sessionId || raw.turnId !== key.turnId) {
    throw new Error('invalid_schedule_result_route');
  }
  if (raw.resultDelivery === null) return null;
  const route = normalizeScheduleResultDelivery(raw.resultDelivery);
  if (!route || route.users.some(user => !user.startsWith('ou_'))) throw new Error('invalid_schedule_result_route');
  return route;
}

export function recordScheduleResultRoute(dataDir: string, key: ScheduleResultRouteKey, resultDelivery: ScheduleResultDelivery | null): void {
  const route = resultDelivery === null ? null : normalizeScheduleResultDelivery(resultDelivery);
  if (route === undefined || route?.users.some(user => !user.startsWith('ou_'))) throw new Error('invalid_schedule_result_route');
  const path = routePath(dataDir, key);
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  for (const directory of [dirname(dirname(path)), dirname(path)]) {
    if (!lstatSync(directory).isDirectory() || lstatSync(directory).isSymbolicLink()) throw new Error('invalid_schedule_result_route_directory');
  }
  withFileLockSync(path, () => {
    const existing = readScheduleResultRoute(dataDir, key);
    if (existing !== undefined) {
      if (JSON.stringify(existing) !== JSON.stringify(route)) throw new Error('schedule_result_route_conflict');
      return;
    }
    atomicWriteFileSync(path, JSON.stringify({ ...key, resultDelivery: route }),
      { mode: 0o600, durable: true, followTargetSymlink: false });
  });
}

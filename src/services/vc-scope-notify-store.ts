import { mkdirSync, readFileSync, rmSync } from 'node:fs';
import { resolve } from 'node:path';
import { atomicWriteFileSync } from '../utils/atomic-write.js';

const pendingNotifications = new Map<string, Promise<void>>();
const observations = new Map<string, { latestId: number; resetGeneration: number; acknowledgedReset: number }>();
let nextObservationId = 0;

export function beginVcScopeObservation(): number {
  return ++nextObservationId;
}

export async function notifyVcMissingScopesOnce(args: {
  dataDir: string;
  larkAppId: string;
  adminOpenId?: string;
  missingScopes: readonly string[];
  notify: () => Promise<boolean>;
  observationId?: number;
}): Promise<void> {
  const filePath = resolve(args.dataDir, `vc-scope-notified-${args.larkAppId}.json`);
  const observation = observations.get(filePath) ?? { latestId: 0, resetGeneration: 0, acknowledgedReset: 0 };
  observations.set(filePath, observation);
  if (args.observationId !== undefined) observation.latestId = Math.max(observation.latestId, args.observationId);
  if (args.missingScopes.length === 0 && (args.observationId === undefined || args.observationId >= observation.latestId)) {
    observation.resetGeneration += 1;
  }
  const previous = pendingNotifications.get(filePath) ?? Promise.resolve();
  const current = previous.catch(() => undefined).then(async () => {
    if (args.observationId !== undefined && args.observationId < observation.latestId) return;
    const resetGeneration = observation.resetGeneration;
    if (args.missingScopes.length === 0) {
      rmSync(filePath, { force: true });
      observation.acknowledgedReset = resetGeneration;
      return;
    }
    if (!args.adminOpenId) return;
    const fingerprint = JSON.stringify([args.adminOpenId, [...new Set(args.missingScopes)].sort()]);
    let recordedFingerprint: unknown;
    try {
      recordedFingerprint = JSON.parse(readFileSync(filePath, 'utf8'))?.fingerprint;
    } catch {
      recordedFingerprint = undefined;
    }
    if (observation.acknowledgedReset === resetGeneration && recordedFingerprint === fingerprint) return;
    if (!await args.notify()) return;
    mkdirSync(args.dataDir, { recursive: true });
    atomicWriteFileSync(filePath, JSON.stringify({ fingerprint, notifiedAt: Date.now() }) + '\n', { durable: true });
    observation.acknowledgedReset = resetGeneration;
  });
  pendingNotifications.set(filePath, current);
  try {
    await current;
  } finally {
    if (pendingNotifications.get(filePath) === current) pendingNotifications.delete(filePath);
  }
}

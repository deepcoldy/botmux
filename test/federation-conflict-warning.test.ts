import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { addMembership, listMemberships, pinMembershipHub, notifyHubIdentityConflicts } from '../src/services/federation-membership-store.js';
import { handleFederationSpokeApi } from '../src/dashboard/federation-spoke-api.js';
let directory: string;
beforeEach(() => { vi.useFakeTimers(); vi.setSystemTime(1000); directory = mkdtempSync(join(tmpdir(), 'conflict-warning-')); });
afterEach(() => { rmSync(directory, { recursive: true, force: true }); vi.useRealTimers(); });
it('notifies the owner once per bot and persists reservation before a failed or overlapping delivery', async () => {
  const member = addMembership(directory, { hubUrl: 'http://hub', teamId: 'team', teamName: 'team', deploymentId: 'self', syncToken: 'sync', hubDeploymentId: 'hub' });
  const send = vi.fn(async () => { throw new Error('receipt_lost'); });
  await notifyHubIdentityConflicts(directory, 'cli_worker', send); expect(send).not.toHaveBeenCalled();
  pinMembershipHub(directory, member, 'new-hub');
  await Promise.all([notifyHubIdentityConflicts(directory, 'cli_worker', send), notifyHubIdentityConflicts(directory, 'cli_worker', send)]);
  await vi.advanceTimersByTimeAsync(3600_000);
  await notifyHubIdentityConflicts(directory, 'cli_worker', send);
  expect(send).toHaveBeenCalledTimes(1);
  expect(listMemberships(directory)[0]).toMatchObject({ hubDeploymentId: 'hub', hubIdentityConflict: true });
  await notifyHubIdentityConflicts(directory, 'cli_other', send); expect(send).toHaveBeenCalledTimes(2);
  addMembership(directory, { ...listMemberships(directory)[0], syncToken: 'rotated' });
  await notifyHubIdentityConflicts(directory, 'cli_worker', send); expect(send).toHaveBeenCalledTimes(2);
});
it('exposes persisted conflict without leaking credentials through the dashboard status endpoint', async () => {
  addMembership(directory, { hubUrl: 'http://hub', teamId: 'team', teamName: 'team', deploymentId: 'self', syncToken: 'secret-sync', delegationToken: 'secret-delegate', hubIdentityConflict: true });
  let body = '';
  await handleFederationSpokeApi({ method: 'GET' } as any, { writeHead() {}, end(value: string) { body = value; } } as any,
    new URL('http://dashboard/api/team/federation-status'), { dataDir: directory });
  expect(JSON.parse(body).memberships[0].hubIdentityConflict).toBe(true);
  expect(body).not.toContain('secret-sync'); expect(body).not.toContain('secret-delegate');
});

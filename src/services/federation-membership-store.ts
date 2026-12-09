/**
 * Federation membership store (SPOKE side): which remote teams THIS deployment
 * has joined, and the syncToken/hub needed to push bots + pull the shared roster.
 *
 * Storage: `{dataDir}/federation-memberships.json`, atomic writes. Keyed by
 * `${hubUrl}::${teamId}` so a deployment can join multiple teams / hubs.
 */
import { existsSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { atomicWriteFileSync } from '../utils/atomic-write.js';
import { isJsonObject, readJsonFileSoft } from '../utils/json-file.js';
import { withFileLockSync } from '../utils/file-lock.js';
import { logger } from '../utils/logger.js';

export interface RemoteMembership {
  hubUrl: string;
  teamId: string;
  teamName: string;
  syncToken: string;
  deploymentId: string;
  joinedAt: number;
  /** Token THIS spoke issued to the hub at join; the hub presents it on
   *  delegate-group calls so we can verify the request came from a hub we joined. */
  delegationToken?: string;
  hubDeploymentId?: string;
  hubIdentityConflict?: boolean;
  hubConflictNotifications?: Record<string, number>;
}

type FileShape = Record<string, RemoteMembership>; // key = `${hubUrl}::${teamId}`

function filePath(dataDir: string): string {
  return join(dataDir, 'federation-memberships.json');
}

function keyOf(hubUrl: string, teamId: string): string {
  return `${hubUrl}::${teamId}`;
}

function readFile(dataDir: string): FileShape {
  // 损坏的文件被隔离为 .corrupt-*（而不是被下一次写入覆盖），见 utils/json-file.ts。
  return readJsonFileSoft<FileShape>(filePath(dataDir), {
    fallback: () => ({}),
    validate: isJsonObject,
    label: 'federation-membership-store',
  });
}

function writeFileAtomic(dataDir: string, data: FileShape): void {
  if (!existsSync(dataDir)) mkdirSync(dataDir, { recursive: true });
  atomicWriteFileSync(filePath(dataDir), JSON.stringify(data, null, 2) + '\n', { followTargetSymlink: false });
}

/** Record (or replace) a remote-team membership. */
export function addMembership(dataDir: string, m: Omit<RemoteMembership, 'joinedAt'> & { joinedAt?: number }, now: number = Date.now()): RemoteMembership {
  mkdirSync(dataDir, { recursive: true });
  return withFileLockSync(filePath(dataDir), () => {
    const data = readFile(dataDir);
    const previous = data[keyOf(m.hubUrl, m.teamId)];
    if (previous?.hubDeploymentId && m.hubDeploymentId && previous.hubDeploymentId !== m.hubDeploymentId) throw new Error('hub_identity_conflict');
    const full: RemoteMembership = { ...m, joinedAt: m.joinedAt ?? now,
      hubDeploymentId: previous?.hubDeploymentId ?? m.hubDeploymentId,
      hubIdentityConflict: previous?.hubIdentityConflict || m.hubIdentityConflict,
      hubConflictNotifications: previous?.hubConflictNotifications ?? m.hubConflictNotifications };
    data[keyOf(m.hubUrl, m.teamId)] = full;
    writeFileAtomic(dataDir, data);
    return full;
  });
}

export function membershipCredentialsMatch(current: RemoteMembership, expected: RemoteMembership): boolean {
  return current.hubUrl === expected.hubUrl && current.teamId === expected.teamId
    && current.deploymentId === expected.deploymentId && current.joinedAt === expected.joinedAt
    && current.syncToken === expected.syncToken && current.delegationToken === expected.delegationToken;
}

export function pinMembershipHub(dataDir: string, expected: RemoteMembership, hubDeploymentId: string): RemoteMembership | undefined {
  if (!/^[A-Za-z0-9_-]{1,240}$/.test(hubDeploymentId)) throw new Error('invalid_hub_identity');
  mkdirSync(dataDir, { recursive: true });
  return withFileLockSync(filePath(dataDir), () => {
    const data = readFile(dataDir);
    const current = data[keyOf(expected.hubUrl, expected.teamId)];
    if (!current || !membershipCredentialsMatch(current, expected)) return;
    if (current.hubDeploymentId && current.hubDeploymentId !== hubDeploymentId) {
      current.hubIdentityConflict = true;
      writeFileAtomic(dataDir, data);
      logger.warn(`[federation-membership] hub_identity_conflict team=${current.teamId}`);
      return;
    }
    if (current.hubIdentityConflict) return;
    if (!current.hubDeploymentId) {
      current.hubDeploymentId = hubDeploymentId;
      writeFileAtomic(dataDir, data);
    }
    return current;
  });
}

/** All remote teams this deployment has joined. */
export function listMemberships(dataDir: string): RemoteMembership[] {
  return Object.values(readFile(dataDir));
}

export async function notifyHubIdentityConflicts(dataDir: string, appId: string,
  send: (membership: RemoteMembership) => Promise<void>): Promise<void> {
  const claims = withFileLockSync(filePath(dataDir), () => {
    const data = readFile(dataDir);
    const pending: RemoteMembership[] = [];
    for (const member of Object.values(data)) {
      if (!member.hubIdentityConflict || member.hubConflictNotifications?.[appId] !== undefined) continue;
      member.hubConflictNotifications = { ...member.hubConflictNotifications, [appId]: Date.now() };
      pending.push(member);
    }
    if (pending.length) writeFileAtomic(dataDir, data);
    return pending;
  });
  for (const member of claims) {
    try { await send(member); }
    catch { logger.warn(`[federation-membership] hub_identity_conflict_notification_unknown team=${member.teamId}`); }
  }
}

/** Find the membership whose delegationToken matches (verifies an incoming
 *  hub→spoke delegate call came from a hub this deployment actually joined). */
export function findMembershipByDelegationToken(dataDir: string, token: string): RemoteMembership | null {
  if (!token) return null;
  return Object.values(readFile(dataDir)).find(m => m.delegationToken === token) ?? null;
}

/** Remove one membership. Returns true if removed. */
export function removeMembership(dataDir: string, hubUrl: string, teamId: string): boolean {
  mkdirSync(dataDir, { recursive: true });
  return withFileLockSync(filePath(dataDir), () => {
    const data = readFile(dataDir);
    const key = keyOf(hubUrl, teamId);
    if (!data[key]) return false;
    delete data[key];
    writeFileAtomic(dataDir, data);
    return true;
  });
}

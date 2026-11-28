/**
 * Federation store (HUB side): which remote deployments have joined each team,
 * and the bots they last advertised. The hub aggregates these with its own local
 * roster so every member sees a shared cross-deployment roster.
 *
 * A deployment registers once via an invite (→ teamId) and is issued a long-lived
 * `syncToken` (high-entropy, never logged) used for subsequent sync/roster pulls.
 *
 * Storage: `{dataDir}/federations.json`, atomic writes. Single dashboard writer
 * (same assumption as invite-store): register/sync are read-modify-write.
 */
import { existsSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { randomBytes } from 'node:crypto';
import { atomicWriteFileSync } from '../utils/atomic-write.js';
import { readJsonFileSoft } from '../utils/json-file.js';

export interface FederatedBot {
  larkAppId: string;
  botName: string;
  cliId: string;
  /** Whether this bot has real Feishu transport. A core-only (apiOnly) bot is
   *  `false` — it has no Feishu identity, so it can be neither a group creator
   *  nor an invited member cross-deployment. Explicitly true/false on new
   *  versions; ABSENT means a pre-capability spoke → treated as legacy normal
   *  (true) for backward compatibility. */
  larkTransportEnabled?: boolean;
  /** Owner marked this bot "不参与调度" (BotConfig.dispatchExcluded): peers must
   *  not pick it as a dispatch executor. Only an explicit `true` is
   *  federated; absent = participates (legacy spokes never send it). */
  dispatchExcluded?: boolean;
  /** Tenant-stable bot id (used by P2 拉群 to add the bot cross-app). */
  botUnionId?: string;
  adminUnionIds?: string[];
  dispatchAdminUnionIds?: string[];
  capability?: string | null;
  hasTeamRole?: boolean;
  /** Owner (the person) of this bot, tenant-stable union_id — so 拉群 can pull
   *  the owner into the group by union_id (open_id is app-scoped, union_id not). */
  ownerUnionId?: string;
  ownerName?: string;
}

export interface FederatedDeployment {
  deploymentId: string;
  name: string;
  syncToken: string;
  bots: FederatedBot[];
  joinedAt: number;
  lastSeenAt: number;
  /** The spoke deployment's OWNER (the person), tenant-stable union_id. Hub uses
   *  this — derived from syncToken — as the trusted operator identity when this
   *  spoke initiates 拉群 (so the operator is pulled into the group). */
  ownerUnionId?: string;
  ownerName?: string;
  /** Spoke's dashboard base URL — so this hub can call back to delegate 拉群
   *  (hub→spoke) when no local online bot can be the group creator. */
  callbackUrl?: string;
  /** Token the SPOKE issued to THIS hub at join; the hub presents it on
   *  delegate calls so the spoke can verify the request is from its hub. */
  delegationToken?: string;
}

interface FileShape {
  version: 1;
  /** teamId → member deployments */
  teams: Record<string, FederatedDeployment[]>;
}

function filePath(dataDir: string): string {
  return join(dataDir, 'federations.json');
}

function readFile(dataDir: string): FileShape {
  // 损坏的文件被隔离为 .corrupt-*（而不是被下一次写入覆盖），见 utils/json-file.ts。
  const parsed = readJsonFileSoft<FileShape>(filePath(dataDir), {
    fallback: () => ({ version: 1, teams: {} }),
    validate: (v): v is FileShape => {
      const teams = !!v && (v as { teams?: unknown }).teams;
      return typeof teams === 'object' && teams !== null;
    },
    label: 'federation-store',
  });
  return { version: 1, teams: parsed.teams };
}

function writeFileAtomic(dataDir: string, data: FileShape): void {
  if (!existsSync(dataDir)) mkdirSync(dataDir, { recursive: true });
  atomicWriteFileSync(filePath(dataDir), JSON.stringify(data, null, 2) + '\n', { followTargetSymlink: false });
}

export interface RegisterInput {
  deploymentId: string;
  name: string;
  bots: FederatedBot[];
  ownerUnionId?: string;
  ownerName?: string;
  callbackUrl?: string;
  delegationToken?: string;
}

/**
 * Register a NEW remote deployment under a team and issue a fresh syncToken.
 *
 * NOT idempotent on purpose: `deploymentId` is public (it appears in the roster),
 * so re-registering an existing id must NOT hand back its long-lived syncToken —
 * otherwise anyone with an invite could claim another deployment's token by
 * guessing its id. A duplicate returns `{ created: false }` with NO token; the
 * caller surfaces `deployment_already_joined`. Ongoing bot refresh is via
 * `syncDeployment` (syncToken), not this. Re-binding/rotation is a future
 * explicit reset proving the old syncToken.
 */
export function registerDeployment(dataDir: string, teamId: string, input: RegisterInput, now: number = Date.now()): { syncToken: string; created: boolean } {
  const data = readFile(dataDir);
  const list = data.teams[teamId] ?? (data.teams[teamId] = []);
  if (list.some(d => d.deploymentId === input.deploymentId)) return { syncToken: '', created: false };
  const syncToken = randomBytes(24).toString('base64url');
  list.push({ deploymentId: input.deploymentId, name: input.name, syncToken, bots: input.bots, joinedAt: now, lastSeenAt: now, ownerUnionId: input.ownerUnionId, ownerName: input.ownerName, callbackUrl: input.callbackUrl, delegationToken: input.delegationToken });
  writeFileAtomic(dataDir, data);
  return { syncToken, created: true };
}

/** Resolve a syncToken to its {teamId, deployment}, or null. */
export function getDeploymentByToken(dataDir: string, syncToken: string): { teamId: string; deployment: FederatedDeployment } | null {
  if (!syncToken) return null;
  const data = readFile(dataDir);
  for (const [teamId, list] of Object.entries(data.teams)) {
    const deployment = list.find(d => d.syncToken === syncToken);
    if (deployment) return { teamId, deployment };
  }
  return null;
}

/** Refresh a deployment's advertised bots + heartbeat, by syncToken. Returns true if found. */
export function syncDeployment(dataDir: string, syncToken: string, bots: FederatedBot[], owner?: { ownerUnionId?: string; ownerName?: string; name?: string }, now: number = Date.now()): boolean {
  const data = readFile(dataDir);
  for (const list of Object.values(data.teams)) {
    const deployment = list.find(d => d.syncToken === syncToken);
    if (deployment) {
      deployment.bots = bots;
      deployment.lastSeenAt = now;
      // Owner + name can change after join (e.g. binding adopts the owner's
      // Feishu name) — keep them fresh on sync, only overwriting when sent.
      if (owner?.ownerUnionId !== undefined) deployment.ownerUnionId = owner.ownerUnionId;
      if (owner?.ownerName !== undefined) deployment.ownerName = owner.ownerName;
      if (owner?.name) deployment.name = owner.name; // non-empty only → roster grouping follows the owner's Feishu name
      writeFileAtomic(dataDir, data);
      return true;
    }
  }
  return false;
}

/** Member deployments of a team (empty if none). */
export function listFederatedDeployments(dataDir: string, teamId: string): FederatedDeployment[] {
  return readFile(dataDir).teams[teamId] ?? [];
}

/** Member deployments across ALL hosted teams, each tagged with its teamId. */
export function listAllFederatedDeployments(dataDir: string): Array<{ teamId: string; deployment: FederatedDeployment }> {
  const teams = readFile(dataDir).teams;
  const out: Array<{ teamId: string; deployment: FederatedDeployment }> = [];
  for (const [teamId, deps] of Object.entries(teams)) {
    for (const deployment of deps) out.push({ teamId, deployment });
  }
  return out;
}

/** Remove a deployment from a team (leave/kick). Returns true if removed. */
export function removeDeployment(dataDir: string, teamId: string, deploymentId: string): boolean {
  const data = readFile(dataDir);
  const list = data.teams[teamId];
  if (!list) return false;
  const before = list.length;
  data.teams[teamId] = list.filter(d => d.deploymentId !== deploymentId);
  if (data.teams[teamId].length === before) return false;
  writeFileAtomic(dataDir, data);
  return true;
}

/** Remove the deployment owning a syncToken (spoke-initiated leave/revoke). Returns true if removed. */
export function removeDeploymentByToken(dataDir: string, syncToken: string): boolean {
  if (!syncToken) return false;
  const data = readFile(dataDir);
  for (const list of Object.values(data.teams)) {
    const idx = list.findIndex(d => d.syncToken === syncToken);
    if (idx >= 0) { list.splice(idx, 1); writeFileAtomic(dataDir, data); return true; }
  }
  return false;
}

/** Drop all federation records for a team (e.g. when the team is deleted). */
export function removeTeamFederation(dataDir: string, teamId: string): void {
  const data = readFile(dataDir);
  if (data.teams[teamId]) {
    delete data.teams[teamId];
    writeFileAtomic(dataDir, data);
  }
}

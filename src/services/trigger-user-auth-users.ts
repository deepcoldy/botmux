import type { Brand } from '../im/lark/lark-hosts.js';
import { readdirSync } from 'node:fs';
import { getIdentity } from '../im/lark/identity-cache.js';
import { isUsableOpenId, listAuthorizedUsers } from '../utils/user-token.js';
import { BYTEDCLI_HOME_ROOT } from './bytedcli-home.js';
import { listLarkCliAuthOpenIds } from './lark-cli-auth.js';
import { personOf } from './person-directory.js';
import { readCliAuthEpoch } from './cli-auth-epoch.js';
import { queryTriggerUserAuthStatus, type TriggerUserAuthUserStatus } from './trigger-user-auth-status.js';

export interface TriggerUserAuthRosterUser extends TriggerUserAuthUserStatus {
  association: 'bot' | 'unattributed';
  userName?: string;
  stores: { bytedcli: boolean; larkCli: boolean; userToken: boolean };
}
export interface PlatformTriggerUserAuthRosterUser {
  unionId: string;
  openId?: string;
  association: 'bot';
  userName?: string;
  coverage: 'platform-authorizations';
  tools: { bytedcli: TriggerUserAuthUserStatus['tools']['bytedcli']; 'lark-cli': TriggerUserAuthUserStatus['tools']['lark-cli']; 'user-token'?: never };
}
export type AuthorizationRosterUser = TriggerUserAuthRosterUser | PlatformTriggerUserAuthRosterUser;
export interface PlatformTriggerUserAuthRoster {
  coverage: 'platform-authorizations';
  users: PlatformTriggerUserAuthRosterUser[];
  summary: TriggerUserAuthRoster['summary'];
}
export type AuthorizationRoster = TriggerUserAuthRoster | PlatformTriggerUserAuthRoster;
export interface TriggerUserAuthRoster {
  coverage: 'local-stores';
  users: TriggerUserAuthRosterUser[];
  summary: { total: number; bytedcliAuthorized: number; bytedcliUnknown: number; larkAuthorized: number; unattributed: number };
}

let activeProbes = 0;
const probeWaiters = new Set<() => void>();

/** One daemon-wide budget, including overlapping browser requests. */
async function withProbeSlot<T>(signal: AbortSignal | undefined, run: () => Promise<T>): Promise<T> {
  while (activeProbes >= 4) {
    signal?.throwIfAborted();
    await new Promise<void>((resolve, reject) => {
      const cleanup = () => { probeWaiters.delete(wake); signal?.removeEventListener('abort', abort); };
      const wake = () => { cleanup(); resolve(); };
      const abort = () => { cleanup(); reject(signal?.reason ?? new DOMException('Aborted', 'AbortError')); };
      probeWaiters.add(wake); signal?.addEventListener('abort', abort, { once: true });
      if (signal?.aborted) abort();
    });
  }
  signal?.throwIfAborted();
  activeProbes++;
  try { return await run(); }
  finally { activeProbes--; for (const wake of [...probeWaiters]) wake(); }
}

export async function listTriggerUserAuthUsers(
  input: { appId: string; brand: Brand; knownOpenIds?: readonly string[]; signal?: AbortSignal },
  deps: { queryStatus?: typeof queryTriggerUserAuthStatus } = {},
): Promise<TriggerUserAuthRoster> {
  input.signal?.throwIfAborted();
  const bytedcli = new Set<string>();
  try {
    for (const entry of readdirSync(BYTEDCLI_HOME_ROOT, { withFileTypes: true })) {
      if (entry.isDirectory() && entry.name.startsWith('ou_') && isUsableOpenId(entry.name)) bytedcli.add(entry.name);
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
  const larkCli = new Set(listLarkCliAuthOpenIds());
  const tokens = new Map(listAuthorizedUsers(input.appId, input.brand).map(user => [user.openId, user]));
  const known = new Set(input.knownOpenIds ?? []);
  const candidates = [...new Set([...bytedcli, ...larkCli, ...tokens.keys()])].sort()
    .filter(openId => {
      const person = personOf(openId);
      // open_id is app scoped. A known foreign account cannot be relabelled
      // through this Bot's allowlist or a stale token filename.
      return !person || person.appId === input.appId;
    });
  const users = new Array<TriggerUserAuthRosterUser>(candidates.length);
  const epochs = new Array<number>(candidates.length);
  const query = deps.queryStatus ?? queryTriggerUserAuthStatus;
  let next = 0;
  // Manual refreshes never fan out an unbounded number of provider processes.
  await Promise.all(Array.from({ length: Math.min(4, candidates.length) }, async () => {
    while (next < candidates.length) {
      input.signal?.throwIfAborted();
      const index = next++, openId = candidates[index]!;
      const epoch = readCliAuthEpoch(openId);
      epochs[index] = epoch;
      const token = tokens.get(openId);
      const associated = personOf(openId)?.appId === input.appId || tokens.has(openId) || known.has(openId);
      const user = await withProbeSlot(input.signal, () => query({ appId: input.appId, brand: input.brand, openId, signal: input.signal }));
      input.signal?.throwIfAborted();
      // A read concurrent with logout must not publish the old provider result.
      if (readCliAuthEpoch(openId) !== epoch) {
        for (const tool of Object.values(user.tools)) tool.state = 'unknown';
      }
      const name = token?.userName || (associated ? getIdentity(input.appId, openId)?.name : undefined);
      users[index] = {
        ...user, association: associated ? 'bot' : 'unattributed',
        ...(name ? { userName: name } : {}),
        stores: { bytedcli: bytedcli.has(openId), larkCli: larkCli.has(openId), userToken: tokens.has(openId) },
      };
    }
  }));
  input.signal?.throwIfAborted();
  // An earlier completed row can be revoked while a later provider is still
  // running. Check the whole batch again before publishing its counts.
  for (let index = 0; index < users.length; index++) {
    const user = users[index]!;
    if (readCliAuthEpoch(user.openId) !== epochs[index]) {
      for (const tool of Object.values(user.tools)) tool.state = 'unknown';
    }
  }
  const currentUsers = users.filter(user => {
    const person = personOf(user.openId);
    if (person && person.appId !== input.appId) return false;
    user.association = person || tokens.has(user.openId) || known.has(user.openId) ? 'bot' : 'unattributed';
    return true;
  });
  return { coverage: 'local-stores', users: currentUsers, summary: {
    total: currentUsers.length,
    bytedcliAuthorized: currentUsers.filter(user => user.tools.bytedcli.state === 'authorized').length,
    bytedcliUnknown: currentUsers.filter(user => user.tools.bytedcli.state === 'unknown').length,
    larkAuthorized: currentUsers.filter(user => user.tools['lark-cli'].state === 'authorized').length,
    unattributed: currentUsers.filter(user => user.association === 'unattributed').length,
  } };
}

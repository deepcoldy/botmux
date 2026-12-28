/**
 * Revoke one person's trigger-user credentials on this machine.
 *
 * CLI homes are per open_id, shared by every bot on the host. The Meego login
 * is per person once their union_id is known, shared by their bots; revoking
 * for one bot withdraws that bot's consent to use it (shared-login-consent.ts),
 * and {@link revokeAllTriggerUserAuth} removes it for all of them. User tokens are
 * per (app, open_id), so this daemon clears only its own app's file. Platform
 * grants are fetched per turn and are not something this process can revoke;
 * the next platform-mode turn can still receive a new grant. Issuer app homes
 * (`lark-cli-issuer-*`, the shared bootstrap) are app material, not this
 * person's credentials, and are left in place. Legacy unattributed token files
 * are left in place too: their owner cannot be proved.
 */
import { existsSync } from 'node:fs';
import type { Brand } from '../im/lark/lark-hosts.js';
import { dropPublishedIdentitiesForOpenId } from '../core/cli-identity.js';
import { clearAuthorizationNoticesForUser } from '../core/capability-authorization.js';
import { ModelCredentialHealthStore, modelCredentialHealthRoot } from './credential-health.js';
import { logger } from '../utils/logger.js';
import { clearUserToken, isUsableOpenId } from '../utils/user-token.js';
import { bumpCliAuthEpoch } from './cli-auth-epoch.js';
import { bytedcliHomeFor, clearBytedcliAuth, logoutBytedcli } from './bytedcli-auth.js';
import { clearLarkCliAuth, larkCliHomeFor, logoutLarkCli } from './lark-cli-auth.js';
import { clearMeegoAuth, stopMeegoPollersForUser } from './meego-auth.js';
import { meegoPersonRoot } from './bytedcli-home.js';
import { openIdsOfPerson, personOf } from './person-directory.js';
import { clearSharedLoginConsents, revokeSharedLoginConsent, sharedLoginConsented } from './shared-login-consent.js';

export type RemoteLogout = 'skipped' | 'ok' | 'failed';

export type RevokeTriggerUserAuthResult =
  | { ok: false; error: 'invalid_open_id' | 'person_unresolved' }
  | {
    ok: true;
    openId: string;
    removed: { larkCli: boolean; bytedcli: boolean; meego: boolean; userToken: boolean };
    remoteLogout: { larkCli: RemoteLogout; bytedcli: RemoteLogout };
    identitiesDropped: number;
  };

async function remoteLogout(existed: boolean, logout: () => Promise<boolean>): Promise<RemoteLogout> {
  if (!existed) return 'skipped';
  try {
    return (await logout()) ? 'ok' : 'failed';
  } catch {
    return 'failed';
  }
}

export async function revokeTriggerUserAuth(args: {
  openId: string;
  appId: string;
  brand: Brand;
  sessionDataDir: string;
}): Promise<RevokeTriggerUserAuthResult> {
  if (!isUsableOpenId(args.openId)) return { ok: false, error: 'invalid_open_id' };

  // A Meego login still under this open_id moves to the person before the bump
  // below retires its epoch, so it cannot come back later as this bot's consent.
  meegoPersonRoot(args.openId);
  // Bump first so an in-flight mint or login observes the revocation even if
  // the CLI logout call hangs. Logout still runs while the HOME exists.
  // Required before logoutBytedcli AND clearBytedcliAuth: SDK children can
  // recreate deleted files, but cannot stamp the newly persisted epoch.
  bumpCliAuthEpoch(args.openId);
  stopMeegoPollersForUser(args.openId);
  clearAuthorizationNoticesForUser(args.openId);
  const forgetLoginNotices = (): void => {
    try {
      new ModelCredentialHealthStore(modelCredentialHealthRoot(args.sessionDataDir)).forgetToolLogins(args.appId, args.openId);
    } catch (error) {
      // At worst one more login notice is sent.
      logger.warn(`Login notice state was not cleared by a revocation: ${String(error)}`);
    }
  };
  // Now, because the CLI logins stop working here while remote logout can take a
  // minute; and again at the end, because until the user token is deleted below
  // a turn in between still sees a working login and records it.
  forgetLoginNotices();

  const larkHome = larkCliHomeFor(args.openId);
  const bytedHome = bytedcliHomeFor(args.openId);
  const larkExisted = existsSync(larkHome);
  const bytedExisted = existsSync(bytedHome);

  const larkRemote = await remoteLogout(larkExisted, () => logoutLarkCli(args.openId));
  const bytedRemote = await remoteLogout(bytedExisted, () => logoutBytedcli(args.openId));

  if (larkExisted || existsSync(larkHome)) clearLarkCliAuth(args.openId);
  if (bytedExisted || existsSync(bytedHome)) clearBytedcliAuth(args.openId);

  // Meego's login is local files only. One still keyed by this open_id is this
  // app's own: the bump above already moved its newly published home to a
  // fresh epoch directory. One shared by the person's bots stays theirs; this
  // bot only loses the consent to use it.
  let meego: boolean;
  if (personOf(args.openId)) {
    meego = sharedLoginConsented(args.appId, args.openId);
    revokeSharedLoginConsent(args.appId, args.openId);
  } else {
    meego = clearMeegoAuth(args.openId);
  }
  const userToken = clearUserToken(args.appId, args.brand, args.openId);
  const identitiesDropped = dropPublishedIdentitiesForOpenId(args.sessionDataDir, args.openId);
  // Close the whole asynchronous revocation window: offers that started while
  // remote logout was in flight must not survive the deletion of their login.
  clearAuthorizationNoticesForUser(args.openId);
  forgetLoginNotices();

  return {
    ok: true,
    openId: args.openId,
    removed: {
      larkCli: larkExisted && !existsSync(larkHome),
      bytedcli: bytedExisted && !existsSync(bytedHome),
      meego,
      userToken,
    },
    remoteLogout: { larkCli: larkRemote, bytedcli: bytedRemote },
    identitiesDropped,
  };
}

/**
 * `/logout all`: revoke the person's credentials for every bot of theirs on
 * this host, then remove the Meego login they share. `brandOf` gives each
 * bot's brand for its user token; a bot it does not know uses `brand`.
 */
export async function revokeAllTriggerUserAuth(args: {
  openId: string;
  appId: string;
  brand: Brand;
  sessionDataDir: string;
  brandOf: (appId: string) => Brand | undefined;
}): Promise<RevokeTriggerUserAuthResult> {
  if (!isUsableOpenId(args.openId)) return { ok: false, error: 'invalid_open_id' };
  const person = personOf(args.openId);
  if (!person) return { ok: false, error: 'person_unresolved' };
  // Bumped before anything is deleted, as for one bot: a refresh in flight
  // can only write under an epoch that is never handed out again. The shared
  // store is then removed under the same person lock used by migration, BEFORE
  // any remote logout await, so no adoption can slip between the two steps.
  bumpCliAuthEpoch(person.unionId);
  const meego = clearMeegoAuth(args.openId);
  const others = openIdsOfPerson(person.unionId).filter(other => other.openId !== args.openId);
  for (const other of others) {
    await revokeTriggerUserAuth({
      openId: other.openId, appId: other.appId, brand: args.brandOf(other.appId) ?? args.brand, sessionDataDir: args.sessionDataDir,
    });
  }
  const own = await revokeTriggerUserAuth(args);
  if (!own.ok) return own;
  clearSharedLoginConsents(person.unionId);
  return { ...own, removed: { ...own.removed, meego: own.removed.meego || meego } };
}

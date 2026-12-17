/**
 * Which bots may use the logins a person shares across bots.
 *
 * A login keyed by the person (person-directory.ts) is visible to every bot on
 * the host, and every bot may use it unless the person declined that bot's
 * consent card or logged out there (`/logout`). Sending that bot `/login meego`
 * or accepting its consent card lifts the refusal. Refusals are recorded per
 * `(union_id, app)`.
 *
 * A store still keyed by the open_id (the person is not in the directory yet)
 * belongs to that one app, as before.
 */
import { existsSync, mkdirSync, rmSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { atomicWriteFileSync } from '../utils/atomic-write.js';
import { logger } from '../utils/logger.js';
import { personStoreKey } from './person-directory.js';

const CONSENT_ROOT = join(homedir(), '.botmux', 'data', 'shared-login-consent');
const UNION_ID_RE = /^on_[A-Za-z0-9_-]{4,128}$/;
const APP_ID_RE = /^cli_[A-Za-z0-9_-]{1,128}$/;

function consentPath(unionId: string, appId: string): string | undefined {
  return UNION_ID_RE.test(unionId) && APP_ID_RE.test(appId) ? join(CONSENT_ROOT, unionId, appId) : undefined;
}

/** The consent file of the person behind `openId` for `appId`; undefined while their store is still the app's own. */
function personConsentPath(appId: string, openId: string): string | undefined {
  const key = personStoreKey(openId);
  return key === openId ? undefined : consentPath(key, appId);
}

/** True when `appId` may use the shared logins of the person behind `openId`. */
export function sharedLoginConsented(appId: string, openId: string): boolean {
  return !sharedLoginDeclined(appId, openId);
}

/** True when the person behind `openId` declined `appId` and has not consented since. */
export function sharedLoginDeclined(appId: string, openId: string): boolean {
  const path = personConsentPath(appId, openId);
  return !!path && existsSync(`${path}.declined`);
}

function writeMarker(path: string): void {
  try {
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    atomicWriteFileSync(path, String(Date.now()), { mode: 0o600 });
  } catch (error) {
    logger.warn(`[shared-login-consent] could not record ${path}: ${error instanceof Error ? error.message : String(error)}`);
  }
}

/** Record consent for the person `unionId` and bot `appId`. */
export function grantSharedLoginConsentForPerson(unionId: string, appId: string): void {
  const path = consentPath(unionId, appId);
  if (!path) return;
  writeMarker(path);
  rmSync(`${path}.declined`, { force: true });
}

/** Record that the person behind `openId` consented to `appId`. */
export function grantSharedLoginConsent(appId: string, openId: string): void {
  const key = personStoreKey(openId);
  if (key !== openId) grantSharedLoginConsentForPerson(key, appId);
}

/** Record that the person behind `openId` declined `appId`: it stops asking until they consent. */
export function declineSharedLoginConsent(appId: string, openId: string): void {
  const path = personConsentPath(appId, openId);
  if (!path) return;
  writeMarker(`${path}.declined`);
  rmSync(path, { force: true });
}

/** A completed login link may add consent, but must never override a denial. */
export function grantSharedLoginConsentFromChallenge(appId: string, openId: string): void {
  const path = personConsentPath(appId, openId);
  if (path && !existsSync(`${path}.declined`)) writeMarker(path);
}

/** Withdraw `appId`'s use of the shared logins of the person behind `openId`. */
export function revokeSharedLoginConsent(appId: string, openId: string): void {
  declineSharedLoginConsent(appId, openId);
}

/** Withdraw every consent of the person `unionId`. */
export function clearSharedLoginConsents(unionId: string): void {
  if (UNION_ID_RE.test(unionId)) rmSync(join(CONSENT_ROOT, unionId), { recursive: true, force: true });
}

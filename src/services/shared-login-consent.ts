/**
 * Which bots a person allowed to use the logins they share across bots.
 *
 * A login keyed by the person (person-directory.ts) is visible to every bot on
 * the host. Logging in through one bot must not let another one act with that
 * login: each bot needs the person's own consent, given by logging in through
 * that bot, by sending it `/login meego` or by accepting its consent card.
 * Consent is recorded per `(union_id, app)` and is revoked per bot by `/logout`
 * there. Declining the card is recorded too, so the bot stops asking.
 *
 * A store still keyed by the open_id (the person is not in the directory yet)
 * belongs to that one app, as before, and needs no consent.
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
  if (personStoreKey(openId) === openId) return true;
  const path = personConsentPath(appId, openId);
  // A deny written after an allow must fail closed even if a crash or an older
  // daemon left both markers behind. A later explicit allow removes the deny.
  return !!path && existsSync(path) && !existsSync(`${path}.declined`);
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

/** Withdraw the consent the person behind `openId` gave `appId`. */
export function revokeSharedLoginConsent(appId: string, openId: string): void {
  const path = personConsentPath(appId, openId);
  if (path) rmSync(path, { force: true });
}

/** Withdraw every consent of the person `unionId`. */
export function clearSharedLoginConsents(unionId: string): void {
  if (UNION_ID_RE.test(unionId)) rmSync(join(CONSENT_ROOT, unionId), { recursive: true, force: true });
}

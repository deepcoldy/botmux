/**
 * Which bots a person allowed to use the logins they share across bots.
 *
 * A login keyed by the person (person-directory.ts) is visible to every bot on
 * the host. Logging in through one bot must not let another one act with that
 * login: each bot needs the person's own consent, given by logging in through
 * that bot or by accepting its consent card. Consent is recorded per
 * `(union_id, app)` and is revoked per bot by `/logout` there.
 *
 * A store still keyed by the open_id (the person is not in the directory yet)
 * belongs to that one app, as before, and needs no consent.
 */
import { existsSync, mkdirSync, rmSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { atomicWriteFileSync } from '../utils/atomic-write.js';
import { logger } from '../utils/logger.js';
import { personStoreKey } from './person-directory.js';

const CONSENT_ROOT = join(homedir(), '.botmux', 'data', 'shared-login-consent');
const UNION_ID_RE = /^on_[A-Za-z0-9_-]{4,128}$/;
const APP_ID_RE = /^cli_[A-Za-z0-9_-]{4,128}$/;

/** How the consent was given. `legacy`: the person had logged in through this bot before logins were shared. */
export type SharedLoginConsentSource = 'login' | 'card' | 'command' | 'legacy';

function consentPath(unionId: string, appId: string): string | undefined {
  return UNION_ID_RE.test(unionId) && APP_ID_RE.test(appId) ? join(CONSENT_ROOT, unionId, appId) : undefined;
}

/** True when `appId` may use the shared logins of the person behind `openId`. */
export function sharedLoginConsented(appId: string, openId: string): boolean {
  const key = personStoreKey(openId);
  if (key === openId) return true;
  const path = consentPath(key, appId);
  return !!path && existsSync(path);
}

/** Record consent for the person `unionId` and bot `appId`. */
export function grantSharedLoginConsentForPerson(unionId: string, appId: string, source: SharedLoginConsentSource): void {
  const path = consentPath(unionId, appId);
  if (!path) return;
  try {
    mkdirSync(join(CONSENT_ROOT, unionId), { recursive: true, mode: 0o700 });
    atomicWriteFileSync(path, JSON.stringify({ source, at: Date.now() }), { mode: 0o600 });
  } catch (error) {
    logger.warn(`[shared-login-consent] could not record consent of ${unionId} for ${appId}: ${error instanceof Error ? error.message : String(error)}`);
  }
}

/** Record that the person behind `openId` (an open_id of `appId`) consented to `appId`. */
export function grantSharedLoginConsent(appId: string, openId: string, source: SharedLoginConsentSource): void {
  const key = personStoreKey(openId);
  if (key !== openId) grantSharedLoginConsentForPerson(key, appId, source);
}

/** Withdraw the consent the person behind `openId` gave `appId`. */
export function revokeSharedLoginConsent(appId: string, openId: string): void {
  const key = personStoreKey(openId);
  const path = key === openId ? undefined : consentPath(key, appId);
  if (path) rmSync(path, { force: true });
}

/** Withdraw every consent of the person `unionId`. */
export function clearSharedLoginConsents(unionId: string): void {
  if (UNION_ID_RE.test(unionId)) rmSync(join(CONSENT_ROOT, unionId), { recursive: true, force: true });
}

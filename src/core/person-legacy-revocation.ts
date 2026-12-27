/**
 * Apply a person's earlier `/logout all` to an app-scoped login that predates
 * the person directory. Called before a new directory record becomes visible.
 * The union epoch is the durable tombstone; a later explicit login (mtime newer
 * than that tombstone) is preserved.
 */
import { lstatSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { config } from '../config.js';
import * as identity from './cli-identity.js';
import * as epoch from '../services/cli-auth-epoch.js';
import * as bytedcli from '../services/bytedcli-auth.js';
import * as larkCli from '../services/lark-cli-auth.js';
import * as userTokens from '../utils/user-token.js';
import { ModelCredentialHealthStore, modelCredentialHealthRoot } from '../services/credential-health.js';
import { logger } from '../utils/logger.js';

function latestMtimeMs(path: string): number {
  let stat;
  try { stat = lstatSync(path); } catch { return Number.NEGATIVE_INFINITY; }
  if (!stat.isDirectory() || stat.isSymbolicLink()) return stat.mtimeMs;
  // Directory mtimes change on unrelated mkdir/rename activity. Only completed
  // files are evidence of credential freshness.
  let latest = Number.NEGATIVE_INFINITY;
  let entries: string[];
  try { entries = readdirSync(path); } catch { return latest; }
  for (const entry of entries) {
    // Lock/temp write activity is not evidence of a fresh completed login.
    if (entry.endsWith('.lock') || entry.endsWith('.tmp') || entry.startsWith('.botmux-stale-claim-')) continue;
    latest = Math.max(latest, latestMtimeMs(join(path, entry)));
  }
  return latest;
}

/** Synchronous and local-only: remote logout remains best-effort in the normal
 * revocation path, while these epochs prevent old local/in-flight state from
 * being served again once the trusted mapping is published. */
export function revokeLegacyCredentialsBeforePersonRecord(appId: string, openId: string, unionId: string): void {
  let revokedAt = Number.NEGATIVE_INFINITY;
  // Some low-level tests replace the epoch module entirely. Absence of the new
  // read API is equivalent to having no person-wide tombstone, not a reason to
  // block the trusted identity mapping itself.
  try { revokedAt = epoch.cliAuthEpochChangedAt(unionId); } catch { return; }
  if (!Number.isFinite(revokedAt)) return;
  const larkHome = larkCli.larkCliHomeFor(openId);
  const bytedHome = bytedcli.bytedcliHomeFor(openId);
  const larkMtime = latestMtimeMs(larkHome);
  const bytedMtime = latestMtimeMs(bytedHome);
  const legacyLark = larkMtime <= revokedAt && larkMtime !== Number.NEGATIVE_INFINITY;
  const legacyByted = bytedMtime <= revokedAt && bytedMtime !== Number.NEGATIVE_INFINITY;
  const newerLark = larkMtime > revokedAt;
  const newerByted = bytedMtime > revokedAt;
  let cliEpochBumped = false;
  const bumpCliEpoch = () => {
    if (cliEpochBumped) return;
    epoch.bumpCliAuthEpoch(openId);
    cliEpochBumped = true;
  };

  const legacyToken = userTokens.revokeLegacyUserTokenForKnownOwner(appId, openId, revokedAt, bumpCliEpoch);
  if (legacyLark || legacyByted) bumpCliEpoch();
  if (!legacyToken && !legacyLark && !legacyByted) return;

  if (legacyLark) larkCli.clearLarkCliAuth(openId);
  if (legacyByted) bytedcli.clearBytedcliAuth(openId);
  // The union tombstone predates this app's person mapping, so the normal
  // per-openId revocation never cleared this app's login-notice evidence.
  // Drop it best-effort too; otherwise preflight keeps repeating the withdrawn
  // login warning on its 4h/daily cadence. A newer preserved login is recorded
  // again by the next authorized status read.
  try {
    new ModelCredentialHealthStore(modelCredentialHealthRoot(config.session.dataDir))
      .forgetToolLogins(appId, openId);
  } catch (error) {
    // At worst one more login notice is sent.
    logger.warn(`Login notice state was not cleared by legacy revocation: ${String(error)}`);
  }
  // A post-logout login may share the open_id with an older token/home. The
  // epoch bump fences old writers; restamp the proven-new HOME so it survives.
  if (newerLark) epoch.stampCliAuthEpoch(openId, larkHome);
  if (newerByted) epoch.stampCliAuthEpoch(openId, bytedHome);
  identity.dropPublishedIdentitiesForOpenId(config.session.dataDir, openId);
}

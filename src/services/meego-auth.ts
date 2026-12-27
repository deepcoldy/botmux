/**
 * Per-person Meego login, shared by every session of that person.
 *
 * `bytedcli meego` runs the official meegle CLI, which keeps its login in
 * `$HOME/.meegle` (the OS home directory, no override). A trigger-user bytedcli
 * exec runs with a per-session scratch HOME (#2550), so a login made in one
 * session — typically the private chat the person was sent to — existed in that
 * session only: the group topic that needed it kept reporting `no local token`,
 * and the login disappeared when the session closed.
 *
 * The login now lives once per person, outside every session, in
 * `meegoHomeFor(openId)/.meegle`. Each bytedcli exec acting for that person
 * links its scratch `$HOME/.meegle` there (see renderIdentityWrapper), so every
 * session reads the same credentials and a token refresh is written back to the
 * same files — meegle serializes refreshes across processes with its own lock in
 * that directory. Another person's exec links their own directory.
 *
 * Logging in is botmux's job, not the agent's. The wrapper refuses a Meego call
 * that has no login and asks the daemon, which starts the device flow in this
 * directory and sends the link to the person privately. The next call after they
 * approve completes the saved challenge here, from whichever session it comes.
 *
 * The tenant (`dcar` or the default one) picks the meegle profile, so it comes
 * from the session that asked — the same flag, variable or saved setting its own
 * bytedcli call would have used — and is passed to bytedcli by environment. It
 * is never saved here.
 */
import { existsSync, lstatSync, readFileSync, realpathSync, rmSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';
import { atomicWriteFileSync } from '../utils/atomic-write.js';
import { withFileLockSync } from '../utils/file-lock.js';
import { logger } from '../utils/logger.js';
import { parseEnvelope, runBytedcliInHome } from './bytedcli-auth.js';
import { ensureMeegoStore, meegoAuthEpoch, meegoHomeFor, meegoPersonRoot, withMeegoPersonStoreLock, MEEGO_STORE_DIR, MEEGO_TENANTS, type MeegoTenant } from './bytedcli-home.js';
import { personOf } from './person-directory.js';
import { withCliAuthEpochLock } from './cli-auth-epoch.js';
import { grantSharedLoginConsentFromChallenge } from './shared-login-consent.js';
import { MEEGO_CHALLENGE_TTL_MS as CHALLENGE_TTL_MS, meegoChallengePath, meegoGenerationPath, meegoInterruptedPath, meegoNotSavedPath } from './meego-challenge-layout.js';
import { meegoFileStoreEnv } from './meego-file-store.js';

const MAX_CONSECUTIVE_POLL_ERRORS = 10;
const DEFAULT_MAX_PENDING_LINK_DELIVERIES = 1024;
const DEFAULT_MAX_CLEARED_INTERRUPTED_POLLS = 1024;
let maxPendingLinkDeliveries = DEFAULT_MAX_PENDING_LINK_DELIVERIES;
let maxClearedInterruptedPolls = DEFAULT_MAX_CLEARED_INTERRUPTED_POLLS;
const MAX_ERROR_LOG_LENGTH = 200;

/** @internal test-only */
export function __testOnly_setMeegoCacheLimits(
  limits: { maxPendingDeliveries?: number; maxClearedInterrupted?: number } | null,
): void {
  maxPendingLinkDeliveries = limits?.maxPendingDeliveries ?? DEFAULT_MAX_PENDING_LINK_DELIVERIES;
  maxClearedInterruptedPolls = limits?.maxClearedInterrupted ?? DEFAULT_MAX_CLEARED_INTERRUPTED_POLLS;
}

/** A link that turns out used up this soon after bytedcli reported an approved
 *  login it could not save was used up BY that poll. The next poll comes at most
 *  a minute of error backoff later; after a longer gap it is treated as expired. */
const INTERRUPTED_POLL_MS = 2 * 60_000;
/** How long no new link goes out after a login that could not be saved. */
export const MEEGO_NOT_SAVED_HOLD_MS = 30 * 60_000;

interface NotSavedRecord {
  at: number;
  /** The failed challenge this evidence belongs to. Absent only in legacy files. */
  token?: string;
  /** Persistent retry generation; legacy records belong to generation zero. */
  generation?: number;
}

interface InterruptedPoll {
  token: string;
  at: number;
  generation: number;
}

export type MeegoLoginRequest =
  /** The login works now; the refused call can simply run. */
  | { state: 'ready' }
  /** The person has to open `authUrl` (the same one until it expires). */
  | { state: 'link'; authUrl: string; /** Opaque daemon-local proof used only after confirmed private delivery. */ deliveryId?: string }
  /** The person approved the link, but the login was not saved on this host.
   *  Another link would end the same way, so none is made. */
  | { state: 'not_saved' }
  | { state: 'unavailable'; detail: string };

interface ChallengeRequester {
  appId: string;
  openId: string;
  openIdEpoch: number;
}

interface SavedChallenge {
  token: string;
  authUrl: string;
  createdAt: number;
  /** Retry generation captured from the persistent per-person/tenant counter. */
  generation?: number;
  /** The person key and its epoch when this challenge was created. */
  ownerKey?: string;
  ownerEpoch?: number;
  /** Only bots whose private delivery was confirmed may be granted on completion. */
  requestedBy?: ChallengeRequester[];
  /** When bytedcli last reported that the approved login could not be saved or read back. */
  interruptedAt?: number;
}

interface DeliveryProof {
  home: string;
  tenant?: MeegoTenant;
  token: string;
  authUrl: string;
  createdAt: number;
  generation: number;
  ownerKey: string;
  ownerEpoch: number;
  requester: ChallengeRequester;
  expiresAt: number;
  confirmed?: boolean;
}

const pendingLinkDeliveries = new Map<string, DeliveryProof>();

function personScopeKey(openId: string): string {
  return personOf(openId)?.unionId ?? openId;
}

function isSafeMeegoAuthUrl(url: unknown): url is string {
  if (typeof url !== 'string' || !url) return false;
  // Reject whitespace and ASCII control characters before URL parsing because
  // WHATWG URL silently trims surrounding whitespace and strips tabs/newlines.
  if (/[\s\u0000-\u001F\u007F]/.test(url)) return false;
  try {
    const parsed = new URL(url);
    return parsed.protocol === 'https:'
      && parsed.hostname.length > 0
      && !parsed.username
      && !parsed.password;
  } catch {
    return false;
  }
}

function sanitizeErrorMessage(error: unknown): string {
  const raw = error instanceof Error ? error.message : String(error);
  const cleaned = raw
    .replace(/[\r\n\t\u0000-\u001F\u007F]+/g, ' ')
    .replace(/\b(https?:\/\/)([^/\s"'<>@]+@)?([^/\s"'<>?#]+[^\s"'<>?#]*)(\?[^#\s"'<>]*)?(#[^\s"'<>]*)?/gi,
      (_match, scheme: string, userinfo: string | undefined, rest: string, query: string | undefined, hash: string | undefined) =>
        `${scheme}${userinfo ? '[REDACTED]@' : ''}${rest}${query ? '?[REDACTED]' : ''}${hash ? '#[REDACTED]' : ''}`)
    .replace(/\b(Bearer|Basic)\s+[^\s,;'"`]+/gi, '$1 [REDACTED]')
    .replace(/(["']?(?:(?:access[_-]?|refresh[_-]?|complete[_-]?|session[_-]?|auth[_-]?|user[_-]?|id[_-]?)?token|cookie|set-cookie|authorization|secret|password|passwd|api[_-]?key|credential(?:s)?)["']?\s*[:=]\s*)(?:"[^"]*"|'[^']*'|[^\s,;'"`&}]+)/gi,
      '$1[REDACTED]')
    .trim();
  if (cleaned.length <= MAX_ERROR_LOG_LENGTH) return cleaned;
  return `${cleaned.slice(0, MAX_ERROR_LOG_LENGTH - 1)}…`;
}

function isStrictlyInside(parent: string, child: string): boolean {
  const rel = relative(parent, child);
  return rel.length > 0 && rel !== '.' && !rel.startsWith('..') && !isAbsolute(rel);
}

/** Remove only the QR artifact created inside `<home>/.tmp`. Rejects `..`
 *  traversal, sibling-prefix paths (`.tmp-evil`), symlinks escaping `.tmp`,
 *  and never removes `.tmp` itself or `home`. */
function removeScopedQrArtifact(home: string, qrImagePath: unknown): void {
  if (typeof qrImagePath !== 'string' || !qrImagePath || qrImagePath.includes('\0') || !isAbsolute(qrImagePath)) return;
  try {
    const realHome = realpathSync(home);
    const tmpRoot = resolve(home, '.tmp');
    const tmpStat = lstatSync(tmpRoot);
    if (tmpStat.isSymbolicLink() || !tmpStat.isDirectory()) return;
    const realTmpRoot = realpathSync(tmpRoot);
    if (!isStrictlyInside(realHome, realTmpRoot)) return;

    const resolvedQr = resolve(qrImagePath);
    let relFromTmp: string;
    if (isStrictlyInside(tmpRoot, resolvedQr)) {
      relFromTmp = relative(tmpRoot, resolvedQr);
    } else if (isStrictlyInside(realTmpRoot, resolvedQr)) {
      relFromTmp = relative(realTmpRoot, resolvedQr);
    } else {
      return;
    }

    const segments = relFromTmp.split(sep).filter(Boolean);
    if (segments.length === 0 || segments.some(segment => segment === '.' || segment === '..')) return;

    if (segments.length === 1) {
      // Direct child under `.tmp`: delete only that single non-directory entry,
      // never the shared `.tmp` directory itself.
      const leafPath = join(realTmpRoot, segments[0]!);
      const leafStat = lstatSync(leafPath);
      if (!leafStat.isDirectory()) rmSync(leafPath, { force: true });
      return;
    }

    // Strict subdirectory under `.tmp`: verify every directory segment along
    // the path is a real directory (not a symlink) before removing the leaf directory.
    let cursor = realTmpRoot;
    for (let i = 0; i < segments.length - 1; i++) {
      cursor = join(cursor, segments[i]!);
      const segStat = lstatSync(cursor);
      if (segStat.isSymbolicLink() || !segStat.isDirectory()) return;
    }
    const realTargetDir = realpathSync(cursor);
    if (!isStrictlyInside(realTmpRoot, realTargetDir)) return;
    rmSync(realTargetDir, { recursive: true, force: true });
  } catch { /* best effort */ }
}

function prunePendingLinkDeliveries(now: number, reserveOne = false): void {
  for (const [id, proof] of pendingLinkDeliveries) {
    if (proof.expiresAt <= now) pendingLinkDeliveries.delete(id);
  }
  if (!reserveOne || pendingLinkDeliveries.size < maxPendingLinkDeliveries) return;
  for (const [id, proof] of pendingLinkDeliveries) {
    if (proof.confirmed) {
      pendingLinkDeliveries.delete(id);
      if (pendingLinkDeliveries.size < maxPendingLinkDeliveries) return;
    }
  }
  for (const id of pendingLinkDeliveries.keys()) {
    pendingLinkDeliveries.delete(id);
    if (pendingLinkDeliveries.size < maxPendingLinkDeliveries) return;
  }
}

interface Ctx {
  home: string;
  tenant?: MeegoTenant;
  requester?: ChallengeRequester;
  ownerKey?: string;
  ownerEpoch?: number;
}

function challengePath({ home, tenant }: Ctx): string {
  return meegoChallengePath(home, tenant);
}

function readChallenge(ctx: Ctx, now: number): SavedChallenge | null {
  try {
    const raw = JSON.parse(readFileSync(challengePath(ctx), 'utf8')) as Partial<SavedChallenge>;
    if (typeof raw.token !== 'string' || !raw.token || !isSafeMeegoAuthUrl(raw.authUrl)
      || typeof raw.createdAt !== 'number' || !Number.isFinite(raw.createdAt) || raw.createdAt > now
      || now - raw.createdAt > CHALLENGE_TTL_MS) return null;
    const requestedBy = Array.isArray(raw.requestedBy) ? raw.requestedBy.flatMap((entry): ChallengeRequester[] => {
      if (!entry || typeof entry !== 'object') return [];
      const value = entry as Partial<ChallengeRequester>;
      return typeof value.appId === 'string' && typeof value.openId === 'string'
        && typeof value.openIdEpoch === 'number' && Number.isInteger(value.openIdEpoch) && value.openIdEpoch >= 0
        ? [{ appId: value.appId, openId: value.openId, openIdEpoch: value.openIdEpoch }]
        : [];
    }) : [];
    return {
      token: raw.token, authUrl: raw.authUrl, createdAt: raw.createdAt,
      ...(typeof raw.generation === 'number' && Number.isInteger(raw.generation) && raw.generation >= 0 ? { generation: raw.generation } : {}),
      ...(typeof raw.ownerKey === 'string' ? { ownerKey: raw.ownerKey } : {}),
      ...(typeof raw.ownerEpoch === 'number' && Number.isInteger(raw.ownerEpoch) && raw.ownerEpoch >= 0 ? { ownerEpoch: raw.ownerEpoch } : {}),
      ...(requestedBy.length ? { requestedBy } : {}),
      ...(typeof raw.interruptedAt === 'number' && Number.isFinite(raw.interruptedAt) ? { interruptedAt: raw.interruptedAt } : {}),
    };
  } catch { return null; }
}

/** Serialize every botmux challenge mutation across daemons. Provider calls stay
 * outside the lock; only the local read/compare/write/delete sections enter it. */
function withChallengeLock<T>(ctx: Ctx, fn: () => T): T {
  return withFileLockSync(challengePath(ctx), fn);
}

function readRetryGeneration(ctx: Ctx): number {
  try {
    const raw = JSON.parse(readFileSync(meegoGenerationPath(ctx.home, ctx.tenant), 'utf8')) as { generation?: unknown };
    if (!Number.isInteger(raw.generation) || (raw.generation as number) < 0) throw new Error('invalid generation');
    return raw.generation as number;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return 0;
    throw error;
  }
}

/** A human retry is a persistent monotonic generation change, not a wall-clock
 * comparison. Late observations from older tokens become harmless even when
 * they arrive after the replacement link was created. */
function advanceRetryGeneration(ctx: Ctx): number {
  return withChallengeLock(ctx, () => {
    const next = readRetryGeneration(ctx) + 1;
    atomicWriteFileSync(meegoGenerationPath(ctx.home, ctx.tenant), JSON.stringify({ generation: next }), { mode: 0o600, followTargetSymlink: false });
    return next;
  });
}

function removeChallengeUnlocked(ctx: Ctx): boolean {
  try { rmSync(challengePath(ctx), { force: true }); return true; } catch { return false; }
}

function isCompatibleExistingChallenge(existing: SavedChallenge, ctx: Ctx, currentGeneration: number): boolean {
  if ((existing.generation ?? 0) !== currentGeneration) return false;
  if (ctx.ownerKey !== undefined && existing.ownerKey !== ctx.ownerKey) return false;
  if (ctx.ownerEpoch !== undefined && existing.ownerEpoch !== ctx.ownerEpoch) return false;
  return true;
}

type WriteChallengeResult =
  | { status: 'stored'; challenge: SavedChallenge }
  | { status: 'stale_generation' };

/** Publish a newly minted challenge only if no other daemon has already
 * installed a compatible live one while our provider call was in flight,
 * and only while the retry generation captured before `--begin` is still current. */
function writeChallengeIfAbsent(ctx: Ctx, challenge: SavedChallenge, now: number): WriteChallengeResult {
  return withChallengeLock(ctx, () => {
    const currentGeneration = readRetryGeneration(ctx);
    const existing = readChallenge(ctx, now);
    if (existing && isCompatibleExistingChallenge(existing, ctx, currentGeneration)) {
      return { status: 'stored', challenge: existing };
    }
    if ((challenge.generation ?? 0) !== currentGeneration) {
      return { status: 'stale_generation' };
    }
    atomicWriteFileSync(challengePath(ctx), JSON.stringify(challenge), { mode: 0o600, followTargetSymlink: false });
    return { status: 'stored', challenge };
  });
}

/** Confirm a link only after the caller's private provider write succeeded.
 *  Confirmation is strictly one-shot; the proof stays bounded in memory (marked
 *  confirmed) so post-delivery callers that recheck `meegoLoginLinkStillCurrent`
 *  continue validating against real-time revocation, generation, and disk state
 *  without misreporting a normal delivery as `not_saved`. */
export function confirmMeegoLoginLinkDelivery(deliveryId: string): void {
  if (typeof deliveryId !== 'string' || !deliveryId) return;
  const proof = pendingLinkDeliveries.get(deliveryId);
  if (!proof || proof.confirmed) return;
  const now = Date.now();
  if (proof.expiresAt <= now) {
    pendingLinkDeliveries.delete(deliveryId);
    return;
  }
  const ctx: Ctx = { home: proof.home, ...(proof.tenant ? { tenant: proof.tenant } : {}) };
  try {
    if (notSavedInvalidates(ctx, proof, now)) {
      pendingLinkDeliveries.delete(deliveryId);
      return;
    }
    withChallengeLock(ctx, () => {
      const lockedNow = Date.now();
      if (proof.expiresAt <= lockedNow
        || proof.generation !== readRetryGeneration(ctx)
        || notSavedInvalidates(ctx, proof, lockedNow)) {
        pendingLinkDeliveries.delete(deliveryId);
        return;
      }
      const current = readChallenge(ctx, lockedNow);
      if (!current || current.token !== proof.token || current.authUrl !== proof.authUrl
        || current.ownerKey !== proof.ownerKey || current.ownerEpoch !== proof.ownerEpoch
        || (current.generation ?? 0) !== proof.generation) {
        pendingLinkDeliveries.delete(deliveryId);
        return;
      }
      const verifyAndCommit = (ownerEpoch: number, openIdEpoch: number): void => {
        const person = personOf(proof.requester.openId);
        if (ownerEpoch !== proof.ownerEpoch
          || openIdEpoch !== proof.requester.openIdEpoch
          || !person || person.unionId !== proof.ownerKey || person.appId !== proof.requester.appId) {
          pendingLinkDeliveries.delete(deliveryId);
          return;
        }
        proof.confirmed = true;
        const existing = current.requestedBy?.find(entry => entry.appId === proof.requester.appId && entry.openId === proof.requester.openId);
        // A late confirmation from an older request must not overwrite a newer
        // post-revoke fence for the same app/open_id.
        if (existing && existing.openIdEpoch >= proof.requester.openIdEpoch) return;
        const requestedBy = [...current.requestedBy?.filter(entry => !(entry.appId === proof.requester.appId && entry.openId === proof.requester.openId)) ?? [], proof.requester];
        atomicWriteFileSync(challengePath(ctx), JSON.stringify({ ...current, requestedBy }), { mode: 0o600, followTargetSymlink: false });
      };
      if (proof.ownerKey === proof.requester.openId) {
        withCliAuthEpochLock(proof.ownerKey, epoch => verifyAndCommit(epoch, epoch));
      } else {
        withCliAuthEpochLock(proof.ownerKey, ownerEpoch => {
          withCliAuthEpochLock(proof.requester.openId, openIdEpoch => verifyAndCommit(ownerEpoch, openIdEpoch));
        });
      }
    });
  } catch { /* the link still works; only that bot's consent waits for its card */ }
}

/** Revalidate a returned link immediately before every private provider write.
 *  Strictly fail-closed: missing, expired, revoked, wrong-generation, failed,
 *  replaced, or unreadable challenge/generation state all return `false`. */
export function meegoLoginLinkStillCurrent(deliveryId: string): boolean {
  if (typeof deliveryId !== 'string' || !deliveryId) return false;
  const proof = pendingLinkDeliveries.get(deliveryId);
  if (!proof) return false;
  const now = Date.now();
  if (proof.expiresAt <= now) {
    pendingLinkDeliveries.delete(deliveryId);
    return false;
  }
  const ctx: Ctx = { home: proof.home, ...(proof.tenant ? { tenant: proof.tenant } : {}) };
  try {
    if (meegoAuthEpoch(proof.requester.openId) !== proof.ownerEpoch) return false;
    const currentOpenIdEpoch = withCliAuthEpochLock(proof.requester.openId, current => current);
    if (currentOpenIdEpoch !== proof.requester.openIdEpoch) return false;
    const person = personOf(proof.requester.openId);
    if (!person || person.unionId !== proof.ownerKey || person.appId !== proof.requester.appId) return false;
    if (proof.generation !== readRetryGeneration(ctx)) return false;
    if (notSavedInvalidates(ctx, proof, now)) return false;
    const current = readChallenge(ctx, now);
    if (!current || current.token !== proof.token || current.authUrl !== proof.authUrl
      || current.ownerKey !== proof.ownerKey || current.ownerEpoch !== proof.ownerEpoch
      || (current.generation ?? 0) !== proof.generation) return false;
    return true;
  } catch {
    return false;
  }
}

/** Fallback for callers without a delivery proof (for example a person whose
 * union_id is not known yet). Re-read the durable challenge instead of skipping
 * the generation fence entirely; fails closed on any unreadable state. */
export function meegoLoginUrlStillCurrent(openId: string, tenant: MeegoTenant | undefined, authUrl: string): boolean {
  if (tenant !== undefined && !MEEGO_TENANTS.includes(tenant)) return false;
  if (!isSafeMeegoAuthUrl(authUrl)) return false;
  try {
    const now = Date.now();
    const epoch = meegoAuthEpoch(openId);
    const ctx: Ctx = { home: meegoHomeFor(openId, epoch), ...(tenant ? { tenant } : {}) };
    const current = readChallenge(ctx, now);
    // During a retry's begin window there is no current challenge yet. Never
    // mistake that gap for permission to deliver the previous generation's URL.
    if (!current || current.authUrl !== authUrl || (current.generation ?? 0) !== readRetryGeneration(ctx)) return false;
    if (current.ownerEpoch !== undefined && current.ownerEpoch !== epoch) return false;
    if (current.ownerKey !== undefined && current.ownerKey !== personScopeKey(openId)) return false;
    return !notSavedInvalidates(ctx, current, now);
  } catch {
    return false;
  }
}

/** Clear a completed challenge and grant only requesters whose revocation
 * fences are still current. Lock ordering makes every grant either precede a
 * logout (which then removes it) or observe that logout's epoch and skip. */
function completeChallenge(ctx: Ctx, completed: SavedChallenge): void {
  try {
    withChallengeLock(ctx, () => {
      const current = readChallenge(ctx, Date.now());
      if (!current || current.token !== completed.token) return;
      const finish = () => removeChallengeUnlocked(ctx);
      if (!current.ownerKey || current.ownerEpoch === undefined || !current.requestedBy?.length) {
        finish();
        return;
      }
      withCliAuthEpochLock(current.ownerKey, ownerEpoch => {
        if (ownerEpoch !== current.ownerEpoch) { finish(); return; }
        for (const requester of current.requestedBy ?? []) {
          withCliAuthEpochLock(requester.openId, openIdEpoch => {
            const person = personOf(requester.openId);
            if (openIdEpoch !== requester.openIdEpoch
              || !person || person.unionId !== current.ownerKey || person.appId !== requester.appId) return;
            grantSharedLoginConsentFromChallenge(requester.appId, requester.openId);
          });
        }
        finish();
      });
    });
  } catch { /* login remains usable; consent can still be granted by its card */ }
}

/**
 * Drop a challenge the provider no longer accepts, unless a different live one
 * has replaced it (`replaced`). The comparison and unlink share the writer lock.
 * A local cleanup/persistence failure is `error`, never evidence that a fresh
 * link may safely be started. In particular, failure to write the not-saved
 * marker must not leave the already-used challenge behind for `begin` to reuse.
 */
function retireChallenge(ctx: Ctx, token: string): 'replaced' | 'expired' | 'not_saved' | 'error' {
  try {
    return withChallengeLock(ctx, () => {
      let raw: Partial<SavedChallenge> | null;
      try { raw = JSON.parse(readFileSync(challengePath(ctx), 'utf8')) as Partial<SavedChallenge>; }
      catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') return 'error';
        raw = null;
      }
      if (raw && raw.token !== token) return 'replaced';
      const observed = interruptedEvidence(ctx, token);
      const lost = !!observed
        || (typeof raw?.interruptedAt === 'number' && !interruptedCleared(ctx, token, raw.interruptedAt)
          && Date.now() - raw.interruptedAt <= INTERRUPTED_POLL_MS);
      const generation = observed?.generation ?? raw?.generation ?? 0;
      if (raw && !removeChallengeUnlocked(ctx)) return 'error';
      if (lost) {
        let remembered: NotSavedRecord | null;
        try { remembered = rememberNotSavedUnlocked(ctx, token, generation); } catch { return 'error'; }
        if (!remembered) return 'replaced';
        clearInterrupted(ctx, token);
        return 'not_saved';
      }
      clearInterrupted(ctx, token);
      return 'expired';
    });
  } catch { return 'error'; }
}

function interruptedPath({ home, tenant }: Ctx): string {
  return meegoInterruptedPath(home, tenant);
}

function notSavedPath({ home, tenant }: Ctx): string {
  return meegoNotSavedPath(home, tenant);
}

/** A pending answer clears this exact observation in memory even if its disk
 * cleanup fails; the next expiry must not reuse stale interrupted evidence. */
const clearedInterruptedPolls = new Map<string, number>();
/** Last-resort hold when the marker cannot be written. It is process-local, but
 * prevents that daemon from immediately minting another link; disk remains the
 * cross-daemon record whenever writes work. */
const volatileNotSaved = new Map<string, NotSavedRecord>();

function interruptedKey(ctx: Ctx, token: string): string {
  return `${interruptedPath(ctx)}\0${token}`;
}

function recordClearedInterrupted(key: string, at: number, now = Date.now()): void {
  for (const [existingKey, observedAt] of clearedInterruptedPolls) {
    if (!Number.isFinite(observedAt) || now - observedAt > INTERRUPTED_POLL_MS) {
      clearedInterruptedPolls.delete(existingKey);
    }
  }
  clearedInterruptedPolls.delete(key);
  while (clearedInterruptedPolls.size >= maxClearedInterruptedPolls) {
    const oldest = clearedInterruptedPolls.keys().next().value;
    if (oldest === undefined) break;
    clearedInterruptedPolls.delete(oldest);
  }
  clearedInterruptedPolls.set(key, at);
}

function interruptedCleared(ctx: Ctx, token: string, at: number): boolean {
  const key = interruptedKey(ctx, token);
  const recorded = clearedInterruptedPolls.get(key);
  if (recorded === undefined) return false;
  if (!Number.isFinite(recorded) || Date.now() - recorded > INTERRUPTED_POLL_MS) {
    clearedInterruptedPolls.delete(key);
    return false;
  }
  return recorded === at;
}

function readInterrupted(ctx: Ctx): InterruptedPoll | null {
  try {
    const raw = JSON.parse(readFileSync(interruptedPath(ctx), 'utf8')) as Partial<InterruptedPoll>;
    return typeof raw.token === 'string' && raw.token && typeof raw.at === 'number' && Number.isFinite(raw.at)
      ? { token: raw.token, at: raw.at,
        generation: typeof raw.generation === 'number' && Number.isInteger(raw.generation) && raw.generation >= 0 ? raw.generation : 0 }
      : null;
  } catch { return null; }
}

function interruptedEvidence(ctx: Ctx, token: string): InterruptedPoll | null {
  const current = readInterrupted(ctx);
  return current?.token === token && current.generation === readRetryGeneration(ctx)
    && !interruptedCleared(ctx, token, current.at) && Date.now() - current.at <= INTERRUPTED_POLL_MS
    ? current : null;
}

function clearInterrupted(ctx: Ctx, token: string): void {
  const current = readInterrupted(ctx);
  if (current?.token !== token) return;
  recordClearedInterrupted(interruptedKey(ctx, token), current.at);
  try { rmSync(interruptedPath(ctx), { force: true }); } catch { /* the in-memory clear still fences this daemon */ }
}

/** Record independent per-person/tenant evidence. A pending answer may clear it
 * only while the SAME challenge generation is still current; a late local timeout
 * for an already-retired token cannot overturn another daemon's terminal result. */
function noteInterrupted(ctx: Ctx, token: string, generation: number, interrupted: boolean): void {
  if (!interrupted) {
    try {
      withChallengeLock(ctx, () => {
        const current = readChallenge(ctx, Date.now());
        if (!current || current.token !== token || (current.generation ?? 0) !== generation) return;
        if (notSavedForToken(ctx, token)) return;
        clearInterrupted(ctx, token);
        forgetNotSavedUnlocked(ctx, token);
        // Upgrade compatibility: remove the old inline field too.
        if (current.interruptedAt === undefined) return;
        recordClearedInterrupted(interruptedKey(ctx, token), current.interruptedAt);
        const { interruptedAt: _previous, ...rest } = current;
        atomicWriteFileSync(challengePath(ctx), JSON.stringify(rest), { mode: 0o600, followTargetSymlink: false });
      });
    } catch { /* an ordinary error keeps the previous evidence */ }
    return;
  }
  try {
    withChallengeLock(ctx, () => {
      const at = Date.now();
      clearedInterruptedPolls.delete(interruptedKey(ctx, token));
      atomicWriteFileSync(interruptedPath(ctx), JSON.stringify({ token, at, generation } satisfies InterruptedPoll), { mode: 0o600, followTargetSymlink: false });
      const current = readChallenge(ctx, at);
      if (!current || current.token !== token) rememberNotSavedUnlocked(ctx, token, generation, at);
    });
  } catch { /* the poll remains an ordinary error; no link decision is made here */ }
}

function rememberNotSavedUnlocked(ctx: Ctx, token: string | undefined, generation = 0, at = Date.now()): NotSavedRecord | null {
  // A human retry may have advanced the generation since this observation began.
  // Never overwrite its replacement with an older token's late result.
  if (generation !== readRetryGeneration(ctx)) return null;
  const record: NotSavedRecord = { at, generation, ...(token ? { token } : {}) };
  try {
    atomicWriteFileSync(notSavedPath(ctx), JSON.stringify(record), { mode: 0o600, followTargetSymlink: false });
    // Disk is authoritative after a successful write. Keeping a second live copy
    // here would resurrect the hold after another daemon explicitly clears it.
    volatileNotSaved.delete(notSavedPath(ctx));
    return record;
  } catch (error) {
    volatileNotSaved.set(notSavedPath(ctx), record);
    throw error;
  }
}

function rememberNotSaved(ctx: Ctx, token: string | undefined, generation = 0, at = Date.now()): NotSavedRecord | null {
  return withChallengeLock(ctx, () => rememberNotSavedUnlocked(ctx, token, generation, at));
}

function forgetNotSavedUnlocked(ctx: Ctx, token?: string): void {
  const key = notSavedPath(ctx);
  if (token) {
    const current = recentlyNotSaved(ctx, Date.now());
    if (current?.token && current.token !== token) return;
  }
  volatileNotSaved.delete(key);
  try { rmSync(key, { force: true }); } catch { /* it ages out */ }
}

function forgetNotSaved(ctx: Ctx, token?: string): void {
  withChallengeLock(ctx, () => forgetNotSavedUnlocked(ctx, token));
}

function recentlyNotSaved(ctx: Ctx, now: number): NotSavedRecord | null {
  const generation = readRetryGeneration(ctx);
  const live = (record: NotSavedRecord | null): record is NotSavedRecord =>
    !!record && Number.isFinite(record.at) && record.at <= now && now - record.at < MEEGO_NOT_SAVED_HOLD_MS
    && (record.generation ?? 0) === generation;
  try {
    const raw = JSON.parse(readFileSync(notSavedPath(ctx), 'utf8')) as Partial<NotSavedRecord>;
    const record = typeof raw.at === 'number'
      ? { at: raw.at,
        ...(typeof raw.token === 'string' && raw.token ? { token: raw.token } : {}),
        ...(typeof raw.generation === 'number' && Number.isInteger(raw.generation) && raw.generation >= 0 ? { generation: raw.generation } : {}) }
      : null;
    if (live(record)) return record;
  } catch { /* use the write-failure-only fallback below */ }
  const fallback = volatileNotSaved.get(notSavedPath(ctx)) ?? null;
  return live(fallback) ? fallback : null;
}

function notSavedForToken(ctx: Ctx, token: string, now = Date.now()): NotSavedRecord | null {
  const current = recentlyNotSaved(ctx, now);
  return current && (!current.token || current.token === token) ? current : null;
}

/** A challenge from the failed generation is invalid. Only a persistent human
 * retry (strictly newer generation) can make its replacement deliverable. */
function notSavedInvalidates(ctx: Ctx, challenge: Pick<SavedChallenge, 'createdAt' | 'generation'>, now = Date.now()): NotSavedRecord | null {
  const current = recentlyNotSaved(ctx, now);
  return current && (challenge.generation ?? 0) <= (current.generation ?? 0) ? current : null;
}

function logNotSaved(openId: string, tenant: MeegoTenant | undefined): void {
  logger.warn(`[meego-auth] ${openId}${tenant ? ` (tenant=${tenant})` : ''} approved the Meego link but the login was not saved on this host; no new link for ${MEEGO_NOT_SAVED_HOLD_MS / 60_000} minutes`);
}

function reportNotSaved(openId: string, tenant: MeegoTenant | undefined): void {
  logNotSaved(openId, tenant);
  notifyListeners(notSavedListeners, openId, tenant);
}

/** Re-check under the writer lock: an expired/invalid observation must not
 * authorize deleting a fresh challenge installed by another daemon. */
function clearChallengeIfInvalid(ctx: Ctx, now: number): void {
  try {
    withChallengeLock(ctx, () => {
      if (!readChallenge(ctx, now)) removeChallengeUnlocked(ctx);
    });
  } catch { /* already gone or unreadable */ }
}

function meegoEnv({ home, tenant }: Ctx): Record<string, string> {
  return {
    // `--begin` saves a QR image of the link under TMPDIR; keep it in this
    // person's 0700 HOME rather than the daemon's shared temp directory.
    TMPDIR: join(home, '.tmp'),
    // Empty is the default tenant, whatever the daemon's own environment says.
    BYTEDCLI_MEEGO_TENANT: tenant ?? '',
    ...fileStoreEnv(home),
  };
}

function fileStoreEnv(home: string): Record<string, string> {
  try { return meegoFileStoreEnv(home); } catch (error) {
    logger.warn(`[meego-auth] could not prepare the file login store: ${sanitizeErrorMessage(error)}`);
    return {};
  }
}

async function runMeego(ctx: Ctx, args: string[]) {
  return await runBytedcliInHome(ctx.home, ['-j', 'meego', ...args], meegoEnv(ctx));
}

/** `authorized` only on the provider's own word; a file layout is not proof. */
async function loginStatus(ctx: Ctx): Promise<'authorized' | 'missing' | 'unavailable'> {
  if (!existsSync(join(ctx.home, MEEGO_STORE_DIR))) return 'missing';
  const envelope = parseEnvelope((await runMeego(ctx, ['status'])).stdout);
  const data = envelope?.data as Record<string, unknown> | undefined;
  const official = data?.official_meegle_cli_authenticated;
  const authenticated = typeof official === 'boolean' ? official : data?.authenticated;
  if (envelope?.status !== 'success' || typeof authenticated !== 'boolean') return 'unavailable';
  // `false` with an unknown status means the check itself failed (network), not that there is no login.
  if (!authenticated && data?.official_meegle_cli_status === 'unknown') return 'unavailable';
  return authenticated ? 'authorized' : 'missing';
}

/** Existing provider status, read-only: no challenge creation or login polling.
 * Tenant is explicit so another tenant's saved login cannot resume this tool. */
export async function describeMeegoAuth(openId: string, tenant?: MeegoTenant): Promise<'authorized' | 'missing' | 'unavailable'> {
  if (tenant !== undefined && !MEEGO_TENANTS.includes(tenant)) return 'unavailable';
  try { return await loginStatus({ home: meegoHomeFor(openId), ...(tenant ? { tenant } : {}) }); }
  catch { return 'unavailable'; }
}

/** One poll of a saved challenge; never waits for the person. */
async function completeOnce(ctx: Ctx, token: string, generation: number): Promise<'success' | 'pending' | 'gone' | 'error'> {
  // A deadline shorter than the poll interval: one poll, then MEEGO_LOGIN_TIMEOUT.
  const result = await runMeego(ctx, ['login', '--complete', token, '--max-wait-ms', '1000', '--poll-interval-ms', '2000']);
  const envelope = parseEnvelope(result.stdout);
  const data = envelope?.data as Record<string, unknown> | undefined;
  const error = envelope?.error as Record<string, unknown> | undefined;
  const code = error?.code;
  if (envelope?.status === 'success' && data?.login_status === 'success') return 'success';
  if (envelope?.status === 'success' && data?.login_status === 'expired') return 'gone';
  if (code === 'MEEGO_LOGIN_TIMEOUT') { noteInterrupted(ctx, token, generation, false); return 'pending'; }
  if (code === 'MEEGO_LOGIN_CHALLENGE_NOT_FOUND' || code === 'MEEGO_LOGIN_CHALLENGE_INVALID') return 'gone';
  // Only bytedcli's own report that the provider accepted the link but the login
  // could not be saved or read back. Any other failure (network, provider down,
  // our deadline or a host that slept) says nothing about whether it was used.
  if (/did not persist a usable profile session|save token: primary unavailable/.test(`${error?.message ?? ''} ${error?.details ?? ''}`)) {
    noteInterrupted(ctx, token, generation, true);
  }
  return 'error';
}

interface AttemptOutcome {
  result: MeegoLoginRequest;
  challenge?: SavedChallenge;
}

async function begin(ctx: Ctx, now: number): Promise<AttemptOutcome> {
  const startGeneration = readRetryGeneration(ctx);
  const result = await runMeego(ctx, ['login', '--begin']);
  const envelope = parseEnvelope(result.stdout);
  const data = envelope?.data as Record<string, unknown> | undefined;
  const authUrl = typeof data?.verification_uri_complete === 'string' ? data.verification_uri_complete : '';
  const token = typeof data?.complete_token === 'string' ? data.complete_token : '';
  // The image encodes the same link; nothing reads it.
  removeScopedQrArtifact(ctx.home, data?.qr_image_path);
  if (envelope?.status !== 'success' || !isSafeMeegoAuthUrl(authUrl) || !token) {
    logger.warn('[meego-auth] could not start a login; provider failed or returned an invalid challenge');
    return { result: { state: 'unavailable', detail: 'Meego login could not be started.' } };
  }
  const challenge: SavedChallenge = {
    token, authUrl, createdAt: now, generation: startGeneration,
    ...(ctx.ownerKey ? { ownerKey: ctx.ownerKey } : {}),
    ...(ctx.ownerEpoch !== undefined ? { ownerEpoch: ctx.ownerEpoch } : {}),
  };
  const written = writeChallengeIfAbsent(ctx, challenge, Date.now());
  if (written.status === 'stale_generation') {
    return { result: { state: 'unavailable', detail: 'Meego login generation changed while starting; retry shortly.' } };
  }
  return { result: { state: 'link', authUrl: written.challenge.authUrl }, challenge: written.challenge };
}

async function heldNotSavedOutcome(openId: string, ctx: Ctx): Promise<AttemptOutcome> {
  const status = await loginStatus(ctx);
  if (status === 'authorized') { forgetNotSaved(ctx); return { result: { state: 'ready' } }; }
  if (status === 'unavailable') return { result: { state: 'unavailable', detail: 'Meego status could not be read; retry shortly.' } };
  return { result: { state: 'not_saved' } };
}

/** A newly observed save failure. The explicit `/login meego` retry may start
 * one fresh challenge after reporting the old failure; ordinary callers stay in
 * the hold. A marker write failure still leaves the process-local hold in place. */
async function freshNotSavedOutcome(openId: string, ctx: Ctx, token: string, generation: number, now: number, retryNotSaved: boolean, allowRetryBegin = false): Promise<AttemptOutcome> {
  const status = await loginStatus(ctx);
  if (status === 'authorized') { forgetNotSaved(ctx); return { result: { state: 'ready' } }; }
  if (status === 'unavailable') return { result: { state: 'unavailable', detail: 'Meego status could not be read; retry shortly.' } };
  if (retryNotSaved && allowRetryBegin) {
    forgetNotSaved(ctx, token);
    logNotSaved(openId, ctx.tenant);
    return await begin(ctx, now);
  }
  let remembered: NotSavedRecord | null;
  try { remembered = rememberNotSaved(ctx, token, generation); } catch { remembered = null; }
  if (!remembered && generation !== readRetryGeneration(ctx)) return await begin(ctx, now);
  reportNotSaved(openId, ctx.tenant);
  return { result: { state: 'not_saved' } };
}

async function attempt(openId: string, ctx: Ctx, now: number, retryNotSaved: boolean): Promise<AttemptOutcome> {
  if (retryNotSaved) {
    try { advanceRetryGeneration(ctx); forgetNotSaved(ctx); }
    catch { return { result: { state: 'unavailable', detail: 'Meego retry generation could not be advanced safely.' } };
    }
  }
  let pending = readChallenge(ctx, now);
  if (retryNotSaved && pending && (pending.generation ?? 0) < readRetryGeneration(ctx)) {
    // A human retry starts a fresh token, rather than letting an older poll's
    // eventual result decide the outcome of this request.
    const removed = withChallengeLock(ctx, () => {
      const current = readChallenge(ctx, Date.now());
      if (current && (current.token !== pending!.token || (current.generation ?? 0) !== (pending!.generation ?? 0))) return true;
      return removeChallengeUnlocked(ctx);
    });
    if (!removed) return { result: { state: 'unavailable', detail: 'Meego retry could not retire the previous challenge safely.' } };
    pending = null;
  }
  // A replacement minted before the failed generation became known is held too;
  // only a strictly newer challenge may continue.
  if (!retryNotSaved && (pending ? notSavedInvalidates(ctx, pending, now) : recentlyNotSaved(ctx, now))) {
    return await heldNotSavedOutcome(openId, ctx);
  }
  if (pending) {
    const outcome = await completeOnce(ctx, pending.token, pending.generation ?? 0);
    if (outcome === 'success') {
      completeChallenge(ctx, pending);
      return await freshNotSavedOutcome(openId, ctx, pending.token, pending.generation ?? 0, now, retryNotSaved);
    }
    if (outcome === 'pending') {
      if (!retryNotSaved && notSavedInvalidates(ctx, pending)) return await heldNotSavedOutcome(openId, ctx);
      return { result: { state: 'link', authUrl: pending.authUrl }, challenge: pending };
    }
    if (outcome === 'error') {
      // A different daemon may already have retired this token. Its late,
      // explicit save failure was nevertheless retained independently.
      if (notSavedForToken(ctx, pending.token)) {
        return await freshNotSavedOutcome(openId, ctx, pending.token, pending.generation ?? 0, now, retryNotSaved, true);
      }
      if (!retryNotSaved && notSavedInvalidates(ctx, pending)) return await heldNotSavedOutcome(openId, ctx);
      // A network error does not invalidate the link the person may be opening.
      return {
        result: { state: 'unavailable', detail: 'Meego authorization service unavailable; retry shortly.' },
        challenge: pending,
      };
    }
    // Provider-side expiry only retires the token we actually polled.
    const retired = retireChallenge(ctx, pending.token);
    if (retired === 'expired' || retired === 'not_saved') notifyListeners(challengeGoneListeners, openId, ctx.tenant);
    if (retired === 'not_saved' || (retired === 'error' && notSavedForToken(ctx, pending.token))) {
      return await freshNotSavedOutcome(openId, ctx, pending.token, pending.generation ?? 0, now, retryNotSaved, true);
    }
    if (retired === 'error') return { result: { state: 'unavailable', detail: 'Meego login state could not be cleaned up safely; retry shortly.' } };
  } else {
    // The first read was missing, malformed or expired; re-check under lock so
    // a fresh cross-daemon challenge cannot be removed on this stale evidence.
    clearChallengeIfInvalid(ctx, now);
  }
  const status = await loginStatus(ctx);
  if (status === 'authorized') { forgetNotSaved(ctx); return { result: { state: 'ready' } }; }
  if (status === 'unavailable') return { result: { state: 'unavailable', detail: 'Meego status could not be read; retry shortly.' } };
  if (!retryNotSaved && recentlyNotSaved(ctx, Date.now())) return { result: { state: 'not_saved' } };
  const begun = await begin(ctx, now);
  // Another daemon can publish the failed generation while our provider begin
  // is in flight. Do not return a challenge from that same or an older generation.
  if (!retryNotSaved && begun.challenge && notSavedInvalidates(ctx, begun.challenge)) {
    return { result: { state: 'not_saved' } };
  }
  return begun;
}

interface PollerHandle {
  openId: string;
  ownerKey: string;
  token: string;
  epoch: number;
  stopped: boolean;
  timer?: ReturnType<typeof setTimeout>;
  stop: () => void;
}

const activePollers = new Map<string, PollerHandle>();
type MeegoUserTenantListener = (openId: string, tenant: MeegoTenant | undefined) => void;
const completionListeners = new Set<MeegoUserTenantListener>();
const notSavedListeners = new Set<MeegoUserTenantListener>();
const challengeGoneListeners = new Set<MeegoUserTenantListener>();
let globalPollerGeneration = 0;
const userPollerGeneration = new Map<string, number>();

function notifyListeners(listeners: Set<MeegoUserTenantListener>, openId: string, tenant: MeegoTenant | undefined): void {
  for (const listener of [...listeners]) {
    try { listener(openId, tenant); } catch { /* listener errors must not affect auth cleanup */ }
  }
}

/** Subscribe to every confirmed Meego login (foreground or background), scoped
 *  to the tenant whose credentials became usable. */
export function onMeegoLoginCompleted(listener: MeegoUserTenantListener): () => void {
  completionListeners.add(listener);
  return () => { completionListeners.delete(listener); };
}

/** Subscribe when approval succeeded but the host could not persist a usable
 * login. This is terminal for the current link, not a successful completion. */
export function onMeegoLoginNotSaved(listener: MeegoUserTenantListener): () => void {
  notSavedListeners.add(listener);
  return () => { notSavedListeners.delete(listener); };
}

/** Subscribe when the provider retires a still-pending challenge before its
 *  local TTL. Creation-offer cooldowns must not hide the replacement login. */
export function onMeegoChallengeGone(listener: MeegoUserTenantListener): () => void {
  challengeGoneListeners.add(listener);
  return () => { challengeGoneListeners.delete(listener); };
}

function pollerKey(openId: string, tenant: MeegoTenant | undefined): string {
  return `${openId}\0${tenant ?? ''}`;
}

function stopPoller(key: string): void {
  activePollers.get(key)?.stop();
}

function nextPollDelayMs(elapsedMs: number, consecutiveErrors: number): number {
  const base = elapsedMs < 2 * 60_000 ? 3_000 : elapsedMs < 5 * 60_000 ? 6_000 : 15_000;
  if (consecutiveErrors <= 0) return base;
  const errorBackoff = Math.min(60_000, 3_000 * (2 ** Math.min(consecutiveErrors, 4)));
  return Math.max(base, errorBackoff);
}

async function finishBackgroundNotSaved(
  openId: string, tenant: MeegoTenant | undefined, ctx: Ctx, token: string, generation: number, startEpoch: number,
  knownStatus?: 'authorized' | 'missing' | 'unavailable',
): Promise<'authorized' | 'missing' | 'unavailable' | 'superseded'> {
  let remembered: NotSavedRecord | null;
  try { remembered = rememberNotSaved(ctx, token, generation); } catch { remembered = null; }
  if (!remembered && generation !== readRetryGeneration(ctx)) return 'superseded';
  const status = knownStatus ?? await loginStatus(ctx).catch(() => 'unavailable' as const);
  if (meegoAuthEpoch(openId) !== startEpoch) {
    try { rmSync(ctx.home, { recursive: true, force: true }); } catch { /* best effort */ }
    return 'superseded';
  }
  if (status === 'authorized') { forgetNotSaved(ctx); notifyListeners(completionListeners, openId, tenant); }
  else if (status === 'missing') reportNotSaved(openId, tenant);
  return status;
}

/**
 * Keep one background poller per `(openId, tenant)` while a device-flow
 * challenge is open so approving in the browser persists the login without
 * requiring a second manual command (such as `/login meego`).
 */
function ensureChallengePoller(
  openId: string,
  tenant: MeegoTenant | undefined,
  challenge: SavedChallenge,
  startEpoch: number,
): void {
  const key = pollerKey(openId, tenant);
  const existing = activePollers.get(key);
  if (existing && !existing.stopped && existing.token === challenge.token && existing.epoch === startEpoch) {
    return;
  }
  existing?.stop();

  let consecutiveErrors = 0;
  const handle: PollerHandle = {
    openId,
    ownerKey: challenge.ownerKey ?? personScopeKey(openId),
    token: challenge.token,
    epoch: startEpoch,
    stopped: false,
    stop() {
      if (this.stopped) return;
      this.stopped = true;
      if (this.timer) clearTimeout(this.timer);
      this.timer = undefined;
      if (activePollers.get(key) === this) activePollers.delete(key);
    },
  };
  activePollers.set(key, handle);

  const afterTerminalStatus = (status: 'authorized' | 'missing' | 'unavailable' | 'superseded'): 'continue' | 'stop' => {
    if (status !== 'unavailable') return 'stop';
    // The durable failure is already recorded, but its readback was transiently
    // unavailable. Keep a bounded retry instead of going permanently silent.
    consecutiveErrors += 1;
    return consecutiveErrors >= MAX_CONSECUTIVE_POLL_ERRORS ? 'stop' : 'continue';
  };

  const scheduleNext = () => {
    if (handle.stopped) return;
    if (meegoAuthEpoch(openId) !== startEpoch) {
      handle.stop();
      return;
    }
    const elapsed = Math.max(0, Date.now() - challenge.createdAt);
    const remaining = CHALLENGE_TTL_MS - elapsed;
    const delay = nextPollDelayMs(elapsed, consecutiveErrors);
    if (remaining <= 0 || delay > remaining) {
      handle.stop();
      return;
    }
    handle.timer = setTimeout(() => {
      handle.timer = undefined;
      void tick();
    }, delay);
    handle.timer.unref?.();
  };

  const tick = async () => {
    if (handle.stopped || meegoAuthEpoch(openId) !== startEpoch) {
      handle.stop();
      return;
    }
    let decision: 'continue' | 'stop';
    try {
      decision = await runSerialized(openId, async () => {
        if (handle.stopped || meegoAuthEpoch(openId) !== startEpoch) return 'stop' as const;
        // Read-only path: never recreate a deleted or revoked store directory.
        const ctx: Ctx = { home: meegoHomeFor(openId, startEpoch), tenant };
        const current = readChallenge(ctx, Date.now());
        if (!current || current.token !== challenge.token) {
          // Another daemon may have completed the terminal write between our
          // polls. Its in-process event is not visible here; reconcile the
          // durable token state before stopping this daemon's wait.
          const terminal = notSavedForToken(ctx, challenge.token) ?? interruptedEvidence(ctx, challenge.token);
          if (terminal) {
            const status = await finishBackgroundNotSaved(
              openId, tenant, ctx, challenge.token, terminal.generation ?? 0, startEpoch,
            );
            return afterTerminalStatus(status);
          }
          return 'stop' as const;
        }
        const held = notSavedInvalidates(ctx, current);
        if (held) {
          const status = await finishBackgroundNotSaved(
            openId, tenant, ctx, held.token ?? current.token, held.generation ?? current.generation ?? 0, startEpoch,
          );
          return afterTerminalStatus(status);
        }

        let outcome: 'success' | 'pending' | 'gone' | 'error';
        try {
          outcome = await completeOnce(ctx, current.token, current.generation ?? 0);
        } catch {
          outcome = 'error';
        }
        // Check revocation BEFORE handle.stopped: a revoke calls stopMeegoPollersForUser
        // while completeOnce may still be writing credentials back into the revoked HOME.
        if (meegoAuthEpoch(openId) !== startEpoch) {
          try { rmSync(ctx.home, { recursive: true, force: true }); } catch { /* best effort */ }
          return 'stop' as const;
        }
        if (handle.stopped) return 'stop' as const;

        if (outcome === 'success') {
          completeChallenge(ctx, current);
          const status = await loginStatus(ctx).catch(() => 'unavailable' as const);
          if (meegoAuthEpoch(openId) !== startEpoch) {
            try { rmSync(ctx.home, { recursive: true, force: true }); } catch { /* best effort */ }
            return 'stop' as const;
          }
          logger.info(`[meego-auth] background login completed for ${openId}${tenant ? ` (tenant=${tenant})` : ''} (status=${status})`);
          if (status === 'missing' || status === 'unavailable') {
            const terminalStatus = await finishBackgroundNotSaved(
              openId, tenant, ctx, current.token, current.generation ?? 0, startEpoch, status,
            );
            return afterTerminalStatus(terminalStatus);
          }
          if (status === 'authorized') { forgetNotSaved(ctx); notifyListeners(completionListeners, openId, tenant); }
          return 'stop' as const;
        }
        if (outcome === 'gone') {
          // A newer cross-daemon challenge suppresses the event: the old token's
          // expiry must not invalidate the replacement's creation-offer dedup.
          const retired = retireChallenge(ctx, challenge.token);
          if (retired === 'expired' || retired === 'not_saved') notifyListeners(challengeGoneListeners, openId, tenant);
          if (retired === 'not_saved' || (retired === 'error' && notSavedForToken(ctx, challenge.token))) {
            const status = await finishBackgroundNotSaved(
              openId, tenant, ctx, challenge.token, challenge.generation ?? 0, startEpoch,
            );
            return afterTerminalStatus(status);
          }
          return 'stop' as const;
        }
        if (outcome === 'error') {
          if (notSavedForToken(ctx, current.token)) {
            const status = await finishBackgroundNotSaved(
              openId, tenant, ctx, current.token, current.generation ?? 0, startEpoch,
            );
            return afterTerminalStatus(status);
          }
          const heldAfterPoll = notSavedInvalidates(ctx, current);
          if (heldAfterPoll) {
            const status = await finishBackgroundNotSaved(
              openId, tenant, ctx, heldAfterPoll.token ?? current.token,
              heldAfterPoll.generation ?? current.generation ?? 0, startEpoch,
            );
            return afterTerminalStatus(status);
          }
          consecutiveErrors += 1;
          return consecutiveErrors >= MAX_CONSECUTIVE_POLL_ERRORS ? ('stop' as const) : ('continue' as const);
        }
        const heldAfterPending = notSavedInvalidates(ctx, current);
        if (heldAfterPending) {
          const status = await finishBackgroundNotSaved(
            openId, tenant, ctx, heldAfterPending.token ?? current.token,
            heldAfterPending.generation ?? current.generation ?? 0, startEpoch,
          );
          return afterTerminalStatus(status);
        }
        consecutiveErrors = 0;
        return 'continue' as const;
      });
    } catch {
      consecutiveErrors += 1;
      decision = consecutiveErrors >= MAX_CONSECUTIVE_POLL_ERRORS ? 'stop' : 'continue';
    }
    if (decision === 'stop') handle.stop();
    else scheduleNext();
  };

  scheduleNext();
}

/** Stop any active background Meego completion pollers for `openId` (and any
 *  sibling openIds sharing the same person key) across all tenants, and fence
 *  any in-flight `requestMeegoLogin` for that person from arming a new one. */
export function stopMeegoPollersForUser(openId: string): void {
  const scopeKey = personScopeKey(openId);
  userPollerGeneration.set(openId, (userPollerGeneration.get(openId) ?? 0) + 1);
  if (scopeKey !== openId) {
    userPollerGeneration.set(scopeKey, (userPollerGeneration.get(scopeKey) ?? 0) + 1);
  }
  let personRoot: string | undefined;
  try { personRoot = meegoPersonRoot(openId); } catch { /* unusable openId */ }
  for (const [id, proof] of pendingLinkDeliveries) {
    if (proof.requester.openId === openId
      || proof.ownerKey === scopeKey
      || personScopeKey(proof.requester.openId) === scopeKey
      || (personRoot !== undefined && (proof.home === personRoot || proof.home.startsWith(`${personRoot}/`)))) {
      pendingLinkDeliveries.delete(id);
    }
  }
  for (const handle of [...activePollers.values()]) {
    if (handle.openId === openId
      || handle.ownerKey === scopeKey
      || personScopeKey(handle.openId) === scopeKey) {
      handle.stop();
    }
  }
}

/** Stop every active background Meego completion poller (daemon shutdown / tests),
 *  and fence any in-flight `requestMeegoLogin` from arming a new poller after teardown. */
export function stopAllMeegoPollers(): void {
  globalPollerGeneration += 1;
  userPollerGeneration.clear();
  pendingLinkDeliveries.clear();
  // Teardown drops process-local fences just as a real daemon exit would. The
  // on-disk challenge/interrupted/not-saved records remain authoritative.
  volatileNotSaved.clear();
  clearedInterruptedPolls.clear();
  for (const handle of [...activePollers.values()]) handle.stop();
}

interface RequestFence {
  epoch: number;
  startGlobalGen: number;
  openId: string;
  scopeKey: string;
  startOpenIdGen: number;
  startScopeGen: number;
}

function pollerFenceCurrent(fence: RequestFence): boolean {
  return globalPollerGeneration === fence.startGlobalGen
    && (userPollerGeneration.get(fence.openId) ?? 0) === fence.startOpenIdGen
    && (userPollerGeneration.get(fence.scopeKey) ?? 0) === fence.startScopeGen;
}

async function request(openId: string, tenant: MeegoTenant | undefined, requester: ChallengeRequester | undefined, now: number, fence: RequestFence, retryNotSaved: boolean): Promise<MeegoLoginRequest> {
  const { epoch } = fence;
  // The fence is captured when requestMeegoLogin is called, not when a queued
  // request finally runs. A pre-revoke operation must not recreate a HOME after
  // the revocation has already completed.
  if (meegoAuthEpoch(openId) !== epoch || !pollerFenceCurrent(fence)) {
    return { state: 'unavailable', detail: 'Meego authorization was revoked meanwhile.' };
  }
  const person = personOf(openId);
  const ctx: Ctx = {
    home: ensureMeegoStore(openId, epoch), tenant,
    ...(person ? { ownerKey: person.unionId, ownerEpoch: epoch } : {}),
    ...(requester ? { requester } : {}),
  };
  let result: MeegoLoginRequest;
  let challenge: SavedChallenge | undefined;
  try {
    ({ result, challenge } = await attempt(openId, ctx, now, retryNotSaved));
    if (!retryNotSaved && result.state === 'link' && challenge && notSavedInvalidates(ctx, challenge)) {
      result = { state: 'not_saved' };
      challenge = undefined;
    }
  } catch (error) {
    logger.warn(`[meego-auth] could not read or advance login state safely: ${sanitizeErrorMessage(error)}`);
    return { state: 'unavailable', detail: 'Meego login state could not be read or advanced safely; retry shortly.' };
  }
  if (meegoAuthEpoch(openId) !== epoch) {
    // Revoked meanwhile. Revoking removed the person's directory, but a provider
    // call already running here can write a login back into it afterwards. That
    // epoch is never handed out again; drop what it left.
    try { rmSync(ctx.home, { recursive: true, force: true }); } catch { /* best effort */ }
    stopPoller(pollerKey(openId, tenant));
    return { state: 'unavailable', detail: 'Meego authorization was revoked meanwhile.' };
  }
  if (challenge) {
    // `unavailable` can still carry a live pending challenge after a transient
    // foreground error; it needs the same background completion opportunity.
    if (pollerFenceCurrent(fence)) {
      ensureChallengePoller(openId, tenant, challenge, epoch);
    }
  }
  if (result.state === 'ready') {
    stopPoller(pollerKey(openId, tenant));
    notifyListeners(completionListeners, openId, tenant);
  }
  if (result.state === 'link' && challenge && requester && challenge.ownerKey && challenge.ownerEpoch !== undefined
    && pollerFenceCurrent(fence)) {
    prunePendingLinkDeliveries(now, true);
    const deliveryId = randomBytes(16).toString('hex');
    pendingLinkDeliveries.set(deliveryId, {
      home: ctx.home, ...(tenant ? { tenant } : {}), token: challenge.token, authUrl: challenge.authUrl,
      createdAt: challenge.createdAt, generation: challenge.generation ?? 0,
      ownerKey: challenge.ownerKey, ownerEpoch: challenge.ownerEpoch, requester,
      expiresAt: challenge.createdAt + CHALLENGE_TTL_MS,
    });
    result.deliveryId = deliveryId;
  }
  return result;
}

const inFlight = new Map<string, Promise<unknown>>();

async function runSerialized<T>(openId: string, fn: () => Promise<T>): Promise<T> {
  const key = personScopeKey(openId);
  const previous = inFlight.get(key);
  const work = (async () => {
    await previous?.catch(() => null);
    return await fn();
  })();
  inFlight.set(key, work);
  try { return await work; } finally {
    if (inFlight.get(key) === work) inFlight.delete(key);
  }
}

/**
 * Make this person's Meego login usable, or get a link for them to approve —
 * what `bytedcli meego login` does, with the link going to botmux instead of
 * the terminal.
 *
 * A saved challenge is polled first, so the call made after the person approved
 * finds the login ready, and a background poller also completes it once the
 * person approves in the browser. Serialized per person: two sessions asking
 * at once share one challenge. `requestedBy` is the bot that will send the
 * link; the person completing it consents to that bot using the login.
 * `retryNotSaved`: the person asked for the login themselves, so a login that
 * could not be saved earlier does not hold back a new link.
 */
export async function requestMeegoLogin(
  openId: string, tenant?: MeegoTenant, requestedBy?: string, opts: { retryNotSaved?: boolean } = {},
): Promise<MeegoLoginRequest> {
  meegoPersonRoot(openId);
  if (tenant !== undefined && !MEEGO_TENANTS.includes(tenant)) throw new Error(`[meego-auth] unknown tenant: ${JSON.stringify(tenant)}`);
  const person = personOf(openId);
  const scopeKey = person?.unionId ?? openId;
  // Capture the app-scoped epoch at invocation, not after an async queue or the
  // provider write. A delivery that began before logout can never borrow a
  // newer request's fence when it finally returns.
  const requester = requestedBy && person
    ? { appId: requestedBy, openId, openIdEpoch: withCliAuthEpochLock(openId, current => current) }
    : undefined;
  const fence: RequestFence = {
    epoch: meegoAuthEpoch(openId),
    startGlobalGen: globalPollerGeneration,
    openId,
    scopeKey,
    startOpenIdGen: userPollerGeneration.get(openId) ?? 0,
    startScopeGen: userPollerGeneration.get(scopeKey) ?? 0,
  };
  return await runSerialized(openId, () => request(openId, tenant, requester, Date.now(), fence, opts.retryNotSaved === true));
}

/** Forget this person's Meego login on this host, every epoch included.
 *  Precondition: the revocation epoch was bumped first (revoke-trigger-user-auth). */
export function clearMeegoAuth(openId: string): boolean {
  stopMeegoPollersForUser(openId);
  return withMeegoPersonStoreLock(openId, root => {
    const existed = existsSync(root);
    for (const key of [...volatileNotSaved.keys()]) if (key === root || key.startsWith(`${root}/`)) volatileNotSaved.delete(key);
    for (const key of [...clearedInterruptedPolls.keys()]) if (key === root || key.startsWith(`${root}/`)) clearedInterruptedPolls.delete(key);
    try { rmSync(root, { recursive: true, force: true }); } catch { /* absence is the goal */ }
    return existed && !existsSync(root);
  });
}

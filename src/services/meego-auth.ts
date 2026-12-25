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
import { existsSync, readFileSync, rmSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { dirname, join } from 'node:path';
import { atomicWriteFileSync } from '../utils/atomic-write.js';
import { withFileLockSync } from '../utils/file-lock.js';
import { logger } from '../utils/logger.js';
import { parseEnvelope, runBytedcliInHome } from './bytedcli-auth.js';
import { ensureMeegoStore, meegoAuthEpoch, meegoHomeFor, meegoPersonRoot, withMeegoPersonStoreLock, MEEGO_STORE_DIR, MEEGO_TENANTS, type MeegoTenant } from './bytedcli-home.js';
import { personOf } from './person-directory.js';
import { withCliAuthEpochLock } from './cli-auth-epoch.js';
import { grantSharedLoginConsentFromChallenge } from './shared-login-consent.js';
import { MEEGO_CHALLENGE_TTL_MS as CHALLENGE_TTL_MS, meegoChallengePath } from './meego-challenge-layout.js';
import { meegoFileStoreEnv } from './meego-file-store.js';

const MAX_CONSECUTIVE_POLL_ERRORS = 10;

/** A link that turns out used up this soon after bytedcli reported an approved
 *  login it could not save was used up BY that poll. The next poll comes at most
 *  a minute of error backoff later; after a longer gap it is treated as expired. */
const INTERRUPTED_POLL_MS = 2 * 60_000;
/** How long no new link goes out after a login that could not be saved. */
export const MEEGO_NOT_SAVED_HOLD_MS = 30 * 60_000;
const NOT_SAVED_FILE = '.botmux-meego-not-saved';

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
  ownerKey: string;
  ownerEpoch: number;
  requester: ChallengeRequester;
  expiresAt: number;
}

const pendingLinkDeliveries = new Map<string, DeliveryProof>();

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
    if (typeof raw.token !== 'string' || !raw.token || typeof raw.authUrl !== 'string' || !raw.authUrl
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

function removeChallengeUnlocked(ctx: Ctx): void {
  try { rmSync(challengePath(ctx), { force: true }); } catch { /* already gone */ }
}

/** Publish a newly minted challenge only if no other daemon has already
 * installed a live one while our provider call was in flight. */
function writeChallengeIfAbsent(ctx: Ctx, challenge: SavedChallenge, now: number): SavedChallenge {
  return withChallengeLock(ctx, () => {
    const existing = readChallenge(ctx, now);
    if (existing) return existing;
    atomicWriteFileSync(challengePath(ctx), JSON.stringify(challenge), { mode: 0o600 });
    return challenge;
  });
}

/** Confirm a link only after the caller's private provider write succeeded. */
export function confirmMeegoLoginLinkDelivery(deliveryId: string): void {
  const proof = pendingLinkDeliveries.get(deliveryId);
  if (!proof) return;
  pendingLinkDeliveries.delete(deliveryId);
  if (proof.expiresAt <= Date.now()) return;
  const ctx: Ctx = { home: proof.home, ...(proof.tenant ? { tenant: proof.tenant } : {}) };
  try {
    withChallengeLock(ctx, () => {
      const current = readChallenge(ctx, Date.now());
      if (!current || current.token !== proof.token || current.authUrl !== proof.authUrl
        || current.ownerKey !== proof.ownerKey || current.ownerEpoch !== proof.ownerEpoch) return;
      const existing = current.requestedBy?.find(entry => entry.appId === proof.requester.appId && entry.openId === proof.requester.openId);
      // A late confirmation from an older request must not overwrite a newer
      // post-revoke fence for the same app/open_id.
      if (existing && existing.openIdEpoch >= proof.requester.openIdEpoch) return;
      const requestedBy = [...current.requestedBy?.filter(entry => !(entry.appId === proof.requester.appId && entry.openId === proof.requester.openId)) ?? [], proof.requester];
      atomicWriteFileSync(challengePath(ctx), JSON.stringify({ ...current, requestedBy }), { mode: 0o600 });
    });
  } catch { /* the link still works; only that bot's consent waits for its card */ }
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
 * has replaced it (`replaced`): the comparison and the unlink share the writer
 * lock, so another daemon cannot install a new token between them.
 *
 * The provider answers "expired" both for a link nobody opened in time and for
 * one that was already used. It was used when the poll just before reported a
 * login it could not save (see {@link INTERRUPTED_POLL_MS}). This is remembered, so the person is not asked to approve again.
 */
function retireChallenge(ctx: Ctx, token: string): 'replaced' | 'expired' | 'not_saved' {
  try {
    return withChallengeLock(ctx, () => {
      let raw: Partial<SavedChallenge>;
      try { raw = JSON.parse(readFileSync(challengePath(ctx), 'utf8')) as Partial<SavedChallenge>; }
      catch (error) { return (error as NodeJS.ErrnoException).code === 'ENOENT' ? 'expired' : 'replaced'; }
      if (raw.token !== token) return 'replaced';
      const lost = typeof raw.interruptedAt === 'number' && Date.now() - raw.interruptedAt <= INTERRUPTED_POLL_MS;
      if (lost) rememberNotSaved(ctx);
      removeChallengeUnlocked(ctx);
      return lost ? 'not_saved' : 'expired';
    });
  } catch { return 'replaced'; }
}

/** Record on the challenge whether the last poll failed to save the login; a later
 *  answer ("still waiting") proves the link unused and clears it. */
function noteInterrupted(ctx: Ctx, token: string, interrupted: boolean): void {
  try {
    withChallengeLock(ctx, () => {
      const current = readChallenge(ctx, Date.now());
      if (!current || current.token !== token || (!interrupted && current.interruptedAt === undefined)) return;
      const { interruptedAt: _previous, ...rest } = current;
      atomicWriteFileSync(challengePath(ctx), JSON.stringify(interrupted ? { ...rest, interruptedAt: Date.now() } : rest), { mode: 0o600 });
    });
  } catch { /* the link is then treated as expired, as before */ }
}

function notSavedPath({ home, tenant }: Ctx): string {
  return join(home, tenant ? `${NOT_SAVED_FILE}-${tenant}` : NOT_SAVED_FILE);
}

function rememberNotSaved(ctx: Ctx): void {
  atomicWriteFileSync(notSavedPath(ctx), JSON.stringify({ at: Date.now() }), { mode: 0o600 });
}

function forgetNotSaved(ctx: Ctx): void {
  try { rmSync(notSavedPath(ctx), { force: true }); } catch { /* it ages out */ }
}

function recentlyNotSaved(ctx: Ctx, now: number): boolean {
  try {
    const { at } = JSON.parse(readFileSync(notSavedPath(ctx), 'utf8')) as { at?: unknown };
    return typeof at === 'number' && at <= now && now - at < MEEGO_NOT_SAVED_HOLD_MS;
  } catch { return false; }
}

function logNotSaved(openId: string, tenant: MeegoTenant | undefined): void {
  logger.warn(`[meego-auth] ${openId}${tenant ? ` (tenant=${tenant})` : ''} approved the Meego link but the login was not saved on this host; no new link for ${MEEGO_NOT_SAVED_HOLD_MS / 60_000} minutes`);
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
    logger.warn(`[meego-auth] could not prepare the file login store: ${error instanceof Error ? error.message : String(error)}`);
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
async function completeOnce(ctx: Ctx, token: string): Promise<'success' | 'pending' | 'gone' | 'error'> {
  // A deadline shorter than the poll interval: one poll, then MEEGO_LOGIN_TIMEOUT.
  const result = await runMeego(ctx, ['login', '--complete', token, '--max-wait-ms', '1000', '--poll-interval-ms', '2000']);
  const envelope = parseEnvelope(result.stdout);
  const data = envelope?.data as Record<string, unknown> | undefined;
  const error = envelope?.error as Record<string, unknown> | undefined;
  const code = error?.code;
  if (envelope?.status === 'success' && data?.login_status === 'success') return 'success';
  if (envelope?.status === 'success' && data?.login_status === 'expired') return 'gone';
  if (code === 'MEEGO_LOGIN_TIMEOUT') { noteInterrupted(ctx, token, false); return 'pending'; }
  if (code === 'MEEGO_LOGIN_CHALLENGE_NOT_FOUND' || code === 'MEEGO_LOGIN_CHALLENGE_INVALID') return 'gone';
  // Only bytedcli's own report that the provider accepted the link but the login
  // could not be saved or read back. Any other failure (network, provider down,
  // our deadline or a host that slept) says nothing about whether it was used.
  if (/did not persist a usable profile session|save token: primary unavailable/.test(`${error?.message ?? ''} ${error?.details ?? ''}`)) {
    noteInterrupted(ctx, token, true);
  }
  return 'error';
}

interface AttemptOutcome {
  result: MeegoLoginRequest;
  challenge?: SavedChallenge;
}

async function begin(ctx: Ctx, now: number): Promise<AttemptOutcome> {
  const result = await runMeego(ctx, ['login', '--begin']);
  const envelope = parseEnvelope(result.stdout);
  const data = envelope?.data as Record<string, unknown> | undefined;
  const authUrl = typeof data?.verification_uri_complete === 'string' ? data.verification_uri_complete : '';
  const token = typeof data?.complete_token === 'string' ? data.complete_token : '';
  // The image encodes the same link; nothing reads it.
  if (typeof data?.qr_image_path === 'string' && data.qr_image_path.startsWith(join(ctx.home, '.tmp'))) {
    try { rmSync(dirname(data.qr_image_path), { recursive: true, force: true }); } catch { /* best effort */ }
  }
  if (envelope?.status !== 'success' || !authUrl || !token) {
    logger.warn('[meego-auth] could not start a login; provider failed or returned an invalid challenge');
    return { result: { state: 'unavailable', detail: 'Meego login could not be started.' } };
  }
  const challenge: SavedChallenge = {
    token, authUrl, createdAt: now,
    ...(ctx.ownerKey ? { ownerKey: ctx.ownerKey } : {}),
    ...(ctx.ownerEpoch !== undefined ? { ownerEpoch: ctx.ownerEpoch } : {}),
  };
  const stored = writeChallengeIfAbsent(ctx, challenge, Date.now());
  return { result: { state: 'link', authUrl: stored.authUrl }, challenge: stored };
}

async function attempt(openId: string, ctx: Ctx, now: number, retryNotSaved: boolean): Promise<AttemptOutcome> {
  if (retryNotSaved) forgetNotSaved(ctx);
  const pending = readChallenge(ctx, now);
  let lost = false;
  if (pending) {
    const outcome = await completeOnce(ctx, pending.token);
    if (outcome === 'success') {
      completeChallenge(ctx, pending);
      const status = await loginStatus(ctx);
      if (status === 'authorized') { forgetNotSaved(ctx); return { result: { state: 'ready' } }; }
      if (status === 'missing') {
        rememberNotSaved(ctx);
        logNotSaved(openId, ctx.tenant);
        return { result: { state: 'not_saved' } };
      }
      return { result: { state: 'unavailable', detail: 'Meego login completed but is not usable yet; retry shortly.' } };
    }
    if (outcome === 'pending') return { result: { state: 'link', authUrl: pending.authUrl }, challenge: pending };
    // A network error does not invalidate the link the person may be opening.
    // Keep returning the challenge even for `unavailable`, so a restored login
    // still gets a background poller after this transient foreground failure.
    if (outcome === 'error') return {
      result: { state: 'unavailable', detail: 'Meego authorization service unavailable; retry shortly.' },
      challenge: pending,
    };
    // Provider-side expiry only retires the token we actually polled.
    const retired = retireChallenge(ctx, pending.token);
    if (retired !== 'replaced') notifyListeners(challengeGoneListeners, openId, ctx.tenant);
    lost = retired === 'not_saved';
  } else {
    // The first read was missing, malformed or expired; re-check under lock so
    // a fresh cross-daemon challenge cannot be removed on this stale evidence.
    clearChallengeIfInvalid(ctx, now);
  }
  const status = await loginStatus(ctx);
  if (status === 'authorized') { forgetNotSaved(ctx); return { result: { state: 'ready' } }; }
  // Not before the check above: the login may be readable by now.
  if (lost) logNotSaved(openId, ctx.tenant);
  if (status === 'unavailable') return { result: { state: 'unavailable', detail: 'Meego status could not be read; retry shortly.' } };
  // The person asking for a new login gets a link, also when this very call found out.
  if (!retryNotSaved && recentlyNotSaved(ctx, Date.now())) return { result: { state: 'not_saved' } };
  if (lost) forgetNotSaved(ctx);
  return await begin(ctx, now);
}

interface PollerHandle {
  token: string;
  epoch: number;
  stopped: boolean;
  timer?: ReturnType<typeof setTimeout>;
  stop: () => void;
}

const activePollers = new Map<string, PollerHandle>();
type MeegoUserTenantListener = (openId: string, tenant: MeegoTenant | undefined) => void;
const completionListeners = new Set<MeegoUserTenantListener>();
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
        if (!current || current.token !== challenge.token) return 'stop' as const;

        let outcome: 'success' | 'pending' | 'gone' | 'error';
        try {
          outcome = await completeOnce(ctx, current.token);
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
          if (status === 'missing') { rememberNotSaved(ctx); logNotSaved(openId, tenant); }
          if (status === 'authorized') { forgetNotSaved(ctx); notifyListeners(completionListeners, openId, tenant); }
          return 'stop' as const;
        }
        if (outcome === 'gone') {
          // A newer cross-daemon challenge suppresses the event: the old token's
          // expiry must not invalidate the replacement's creation-offer dedup.
          const retired = retireChallenge(ctx, challenge.token);
          if (retired !== 'replaced') notifyListeners(challengeGoneListeners, openId, tenant);
          if (retired !== 'not_saved') return 'stop' as const;
          // The login may be readable by now.
          const status = await loginStatus(ctx).catch(() => 'unavailable' as const);
          if (meegoAuthEpoch(openId) !== startEpoch) {
            try { rmSync(ctx.home, { recursive: true, force: true }); } catch { /* best effort */ }
            return 'stop' as const;
          }
          if (status === 'authorized') { forgetNotSaved(ctx); notifyListeners(completionListeners, openId, tenant); }
          else logNotSaved(openId, tenant);
          return 'stop' as const;
        }
        if (outcome === 'error') {
          consecutiveErrors += 1;
          return consecutiveErrors >= MAX_CONSECUTIVE_POLL_ERRORS ? ('stop' as const) : ('continue' as const);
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

/** Stop any active background Meego completion pollers for `openId` across all tenants,
 *  and fence any in-flight `requestMeegoLogin` for `openId` from arming a new one. */
export function stopMeegoPollersForUser(openId: string): void {
  userPollerGeneration.set(openId, (userPollerGeneration.get(openId) ?? 0) + 1);
  for (const [id, proof] of pendingLinkDeliveries) if (proof.requester.openId === openId) pendingLinkDeliveries.delete(id);
  const prefix = `${openId}\0`;
  for (const [key, handle] of [...activePollers]) {
    if (key.startsWith(prefix)) handle.stop();
  }
}

/** Stop every active background Meego completion poller (daemon shutdown / tests),
 *  and fence any in-flight `requestMeegoLogin` from arming a new poller after teardown. */
export function stopAllMeegoPollers(): void {
  globalPollerGeneration += 1;
  userPollerGeneration.clear();
  pendingLinkDeliveries.clear();
  for (const handle of [...activePollers.values()]) handle.stop();
}

interface RequestFence {
  epoch: number;
  startGlobalGen: number;
  startUserGen: number;
}

async function request(openId: string, tenant: MeegoTenant | undefined, requester: ChallengeRequester | undefined, now: number, fence: RequestFence, retryNotSaved: boolean): Promise<MeegoLoginRequest> {
  const { epoch, startGlobalGen, startUserGen } = fence;
  // The fence is captured when requestMeegoLogin is called, not when a queued
  // request finally runs. A pre-revoke operation must not recreate a HOME after
  // the revocation has already completed.
  if (meegoAuthEpoch(openId) !== epoch
    || globalPollerGeneration !== startGlobalGen
    || (userPollerGeneration.get(openId) ?? 0) !== startUserGen) {
    return { state: 'unavailable', detail: 'Meego authorization was revoked meanwhile.' };
  }
  const person = personOf(openId);
  const ctx: Ctx = {
    home: ensureMeegoStore(openId, epoch), tenant,
    ...(person ? { ownerKey: person.unionId, ownerEpoch: epoch } : {}),
    ...(requester ? { requester } : {}),
  };
  const { result, challenge } = await attempt(openId, ctx, now, retryNotSaved);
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
    if (globalPollerGeneration === startGlobalGen && (userPollerGeneration.get(openId) ?? 0) === startUserGen) {
      ensureChallengePoller(openId, tenant, challenge, epoch);
    }
  }
  if (result.state === 'ready') {
    stopPoller(pollerKey(openId, tenant));
    notifyListeners(completionListeners, openId, tenant);
  }
  if (result.state === 'link' && challenge && requester && challenge.ownerKey && challenge.ownerEpoch !== undefined
    && globalPollerGeneration === startGlobalGen && (userPollerGeneration.get(openId) ?? 0) === startUserGen) {
    for (const [id, proof] of pendingLinkDeliveries) if (proof.expiresAt <= now) pendingLinkDeliveries.delete(id);
    const deliveryId = randomBytes(16).toString('hex');
    pendingLinkDeliveries.set(deliveryId, {
      home: ctx.home, ...(tenant ? { tenant } : {}), token: challenge.token, authUrl: challenge.authUrl,
      ownerKey: challenge.ownerKey, ownerEpoch: challenge.ownerEpoch, requester,
      expiresAt: challenge.createdAt + CHALLENGE_TTL_MS,
    });
    result.deliveryId = deliveryId;
  }
  return result;
}

const inFlight = new Map<string, Promise<unknown>>();

async function runSerialized<T>(openId: string, fn: () => Promise<T>): Promise<T> {
  const previous = inFlight.get(openId);
  const work = (async () => {
    await previous?.catch(() => null);
    return await fn();
  })();
  inFlight.set(openId, work);
  try { return await work; } finally {
    if (inFlight.get(openId) === work) inFlight.delete(openId);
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
  // Capture the app-scoped epoch at invocation, not after an async queue or the
  // provider write. A delivery that began before logout can never borrow a
  // newer request's fence when it finally returns.
  const requester = requestedBy && person
    ? { appId: requestedBy, openId, openIdEpoch: withCliAuthEpochLock(openId, current => current) }
    : undefined;
  const fence: RequestFence = {
    epoch: meegoAuthEpoch(openId),
    startGlobalGen: globalPollerGeneration,
    startUserGen: userPollerGeneration.get(openId) ?? 0,
  };
  return await runSerialized(openId, () => request(openId, tenant, requester, Date.now(), fence, opts.retryNotSaved === true));
}

/** Forget this person's Meego login on this host, every epoch included.
 *  Precondition: the revocation epoch was bumped first (revoke-trigger-user-auth). */
export function clearMeegoAuth(openId: string): boolean {
  stopMeegoPollersForUser(openId);
  return withMeegoPersonStoreLock(openId, root => {
    const existed = existsSync(root);
    try { rmSync(root, { recursive: true, force: true }); } catch { /* absence is the goal */ }
    return existed && !existsSync(root);
  });
}

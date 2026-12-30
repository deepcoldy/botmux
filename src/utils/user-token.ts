/**
 * User Access Token — self-contained OAuth token management for botmux.
 *
 * Token storage is keyed by (app, authorizing user):
 *   - `~/.botmux/data/user-token-<appId>-<openId>.json` — one file per person
 *   - `~/.botmux/data/user-token-<appId>.json` — LEGACY, pre-openId
 *   - `~/.botmux/data/user-token.json` — LEGACY, pre-multi-bot
 *
 * The openId dimension exists because a token identifies a PERSON, not a bot:
 * without it a second `/login` in the same bot silently overwrites the first,
 * and every later call runs as whoever authorized last (no error, wrong name in
 * the audit trail). Callers that must act as a specific human pass `openId` and
 * get that person's token or nothing — a legacy unstamped file is NEVER accepted
 * for a named person, because we cannot prove whose it is.
 *
 * There is deliberately NO env-var override: a global
 * `FEISHU_USER_ACCESS_TOKEN` would be an invisible bypass around the whole
 * per-user boundary.
 *
 * OAuth login via /login command writes to botmux's own token file.
 * Auto-refreshes expired access_token using refresh_token.
 */
import { readFileSync, mkdirSync, existsSync, unlinkSync, readdirSync, renameSync } from 'node:fs';
import { atomicWriteFileSync } from './atomic-write.js';
import { join, dirname } from 'node:path';
import { homedir } from 'node:os';
import { createHash, randomBytes } from 'node:crypto';
import { logger } from './logger.js';
import { withFileLockSync } from './file-lock.js';
import { type Brand, larkHosts } from '../im/lark/lark-runtime-hosts.js';
import { t } from '../i18n/index.js';
import { type AppVersionReviewLookup, lookupAppVersionReview, reviewHoldsScopes } from './lark-app-version.js';
import { ON_DEMAND_USER_SCOPES, RESOURCE_DOWNLOAD_OAUTH_SCOPES } from './lark-scope-catalog.js';
import { larkScopeSatisfies } from './lark-scope-match.js';
import { isUsableOpenId } from './open-id.js';
import {
  hostedOAuthAppMarked,
  hostedOAuthTransportFor,
  hostedOAuthUnavailableError,
  HOSTED_DEVICE_FLOW_UNSUPPORTED_MESSAGE,
  isHostedDeviceFlowUnsupported,
  type HostedOAuthDevicePayload,
  type HostedOAuthTransport,
} from './hosted-oauth-transport.js';
import type { LarkClientAssertionConfig } from '../im/lark/client-assertion.js';
import { postOAuthWithClientAuth, registeredClientAssertionFor } from '../im/lark/lark-auth.js';
import {
  configuredOAuthCallbackOrigins,
  LOOPBACK_OAUTH_REDIRECT_URI,
  oauthRedirectUriFromBase,
  resolveOAuthRedirectBase,
} from './oauth-redirect.js';

export class HostedDeviceFlowUnsupportedError extends Error {
  constructor() {
    super(HOSTED_DEVICE_FLOW_UNSUPPORTED_MESSAGE);
    this.name = 'HostedDeviceFlowUnsupportedError';
  }
}

// ─── Token paths ──────────────────────────────────────────────────────────────

const DEFAULT_TOKEN_HOME = homedir();
let TOKEN_DIR = join(DEFAULT_TOKEN_HOME, '.botmux', 'data');
let PENDING_DIR = join(TOKEN_DIR, 'oauth-pending');
let CLAIM_DIR = join(TOKEN_DIR, 'oauth-claims');
let CANCEL_DIR = join(TOKEN_DIR, 'oauth-cancelled');
let FAILURE_DIR = join(TOKEN_DIR, 'oauth-failed');
/** 旧版单文件（升级前都是单 feishu bot）。仅作向后兼容读取，不再写入。 */
let LEGACY_TOKEN_PATH = join(TOKEN_DIR, 'user-token.json');

/** Bind every token/pending/claim/cancel/failure path to one test HOME; null restores import-time defaults. */
export function __testOnly_setUserTokenHome(home: string | null): void {
  TOKEN_DIR = join(home ?? DEFAULT_TOKEN_HOME, '.botmux', 'data');
  PENDING_DIR = join(TOKEN_DIR, 'oauth-pending');
  CLAIM_DIR = join(TOKEN_DIR, 'oauth-claims');
  CANCEL_DIR = join(TOKEN_DIR, 'oauth-cancelled');
  FAILURE_DIR = join(TOKEN_DIR, 'oauth-failed');
  LEGACY_TOKEN_PATH = join(TOKEN_DIR, 'user-token.json');
}
const BUFFER_MS = 60_000; // 60s safety margin before expiry

// open_id 形状校验的实现移至零依赖叶子 ./open-id.js，以切断
// user-token → lark-app-version → lark-runtime-hosts → global-config →
// bytedcli-broker-credentials → bytedcli-auth → user-token 的 Bun 链接循环。
// 这里 re-export 保持既有 `from '../utils/user-token.js'` 导入路径不变。
export { isUsableOpenId };

/**
 * Token 文件路径。
 *
 * - 传 `openId` → `user-token-<appId>-<openId>.json`，每个授权人各存一份。
 * - 不传 → `user-token-<appId>.json`，升级前的 per-app 文件；只读不写。
 *
 * 一台机器混挂 Feishu + Lark 多 bot 时，各自的 User Token 互不覆盖、互不串用。
 */
function tokenPathForApp(appId: string, openId?: string): string {
  return isUsableOpenId(openId)
    ? join(TOKEN_DIR, `user-token-${appId}-${openId}.json`)
    : join(TOKEN_DIR, `user-token-${appId}.json`);
}

/** appId is concatenated into a filename next to the token. Same shape rule as open_id. */
const APP_ID_RE = /^[A-Za-z0-9_-]{1,120}$/;

function userTokenEpochPath(appId: string, openId: string): string {
  return join(TOKEN_DIR, `user-token-epoch-${appId}-${openId}`);
}

function parseUserTokenEpoch(text: string): number {
  const n = Number(text.trim());
  return Number.isInteger(n) && n >= 0 && n < Number.MAX_SAFE_INTEGER ? n : 0;
}

/** Unlocked read. Callers inside `withFileLockSync(tokenPath)` must use this, not a locking wrapper. */
function readUserTokenEpochUnlocked(appId: string, openId: string): number {
  try {
    return parseUserTokenEpoch(readFileSync(userTokenEpochPath(appId, openId), 'utf8'));
  } catch {
    return 0;
  }
}

function writeUserTokenEpochUnlocked(appId: string, openId: string, epoch: number): void {
  atomicWriteFileSync(userTokenEpochPath(appId, openId), String(epoch), { mode: 0o600 });
}

/**
 * Snapshot of the per-person epoch. Taken outside the token lock at the start
 * of a login or refresh; the lock re-reads it before any write. A revoke that
 * lands in between makes the two differ and the write is dropped.
 */
function readUserTokenEpoch(appId: string, openId: string): number {
  if (!isUsableOpenId(openId) || !APP_ID_RE.test(appId)) return 0;
  return readUserTokenEpochUnlocked(appId, openId);
}

/** Read-only per-person token revocation epoch for callers that bind previews
 * or probes to a specific authorization generation. Never mutates disk. */
export function getUserTokenEpoch(appId: string, openId?: string): number {
  return isUsableOpenId(openId) ? readUserTokenEpoch(appId, openId) : 0;
}

/**
 * Test-only. Runs after the callback has read the clicker's epoch and before
 * the locked replace, so a test can advance that epoch in the gap a second
 * process would win. Production leaves this null.
 */
let afterCallbackOwnerEpochReadForTest: ((openId: string, epoch: number) => void) | null = null;
export function __setAfterCallbackOwnerEpochReadForTest(
  fn: ((openId: string, epoch: number) => void) | null,
): void {
  afterCallbackOwnerEpochReadForTest = fn;
}

// ─── Types ────────────────────────────────────────────────────────────────────

export interface TokenStore {
  access_token: string;
  refresh_token: string;
  token_type: string;
  expires_at: string;           // ISO 8601
  refresh_expires_at: string;   // ISO 8601
  /** Wall-clock start of the explicit authorization flow, preserved on refresh. */
  authorizationStartedAt?: number;
  /** One-time authorization_code state that produced this token. Used only to
   *  wake the exact matching in-flight session request; refresh preserves it. */
  authorizationState?: string;
  scope: string;
  /**
   * token 所属应用 / 品牌。旧的单文件没有这两个字段（undefined）——按"属于升级前
   * 唯一的那个 feishu bot"兼容处理（见 {@link loadTokenForApp}）。
   */
  appId?: string;
  brand?: Brand;
  /**
   * 完成这次授权的人的 open_id（app-scoped）。旧文件没有这个字段，因此**无法证明
   * 属于谁** —— 按人取 token 时一律不认领这类文件（见 {@link loadTokenForApp}）。
   */
  openId?: string;
  /** 授权人姓名，仅用于 /status、/login status 等展示，非身份依据。 */
  userName?: string;
  /**
   * 本人**显式申请并拿到**的按需权限（ON_DEMAND_USER_SCOPES，如下载附件的 im:resource）。
   * 只有记在这里的按需权限才随后续授权延续、并受「不降权」保护；旧 token 里随默认集带来、
   * 没记在这里的，后续授权不再连带申请（否则会被飞书塞进待审版本卡住审核）。
   */
  onDemandScopes?: string[];
}

interface LoadedTokenStore {
  token: TokenStore;
  source: string;
  /** Exact file selected by the unlocked read; refresh must never fall back to another file. */
  path: string;
}

interface TokenResponse {
  access_token: string;
  refresh_token: string;
  token_type: string;
  expires_in: number;
  refresh_token_expires_in: number;
  scope: string;
  error?: string;
  error_description?: string;
}

// ─── Pending login state ──────────────────────────────────────────────────────

interface PendingLogin {
  state: string;
  redirectUri: string;
  appId: string;
  appSecret: string;
  /** Hosted pending files deliberately persist no client secret. */
  hosted?: true;
  /** Keyless clientAssertion config frozen for callback code exchange. */
  clientAssertion?: LarkClientAssertionConfig;
  brand: Brand;
  /** Origin frozen for this authorization's token/user-info calls. */
  openApiBaseUrl?: string;
  /**
   * 发起这次 /login 的人的 open_id。回调落盘时用它决定文件名，使 token 归属到
   * 具体的人而不是整个 bot。缺省（旧链路 / 无 sender 的入口）→ 写 per-app 文件。
   */
  openId?: string;
  /**
   * Initiator's epoch when the link was created, written into the pending file
   * so a different process (the dashboard callback) can see it. Used only when
   * the person who finishes the login is that same initiator. A forwarded link
   * reads the clicker's epoch after user_info instead. Missing on a pending
   * file from before this field existed, treated as 0: someone who has revoked
   * since (epoch ≥ 1) is refused and must /login again.
   */
  authEpoch?: number;
  /**
   * 这条链接申请的全部 scope。回调换到 token 后拿它对照飞书实际授予的 scope，缺了的要在
   * 结果里点名（旧 pending 文件没有这个字段 → 不做对照，行为同以前）。
   */
  scopes?: string[];
  /** 这条链接显式申请的按需权限；回调拿到后记进 token 的 onDemandScopes。 */
  onDemandScopes?: string[];
  /** Specialized flows may intentionally drop a grant only for the same
   * initiator whose exact token baseline was used to build this link. */
  excludedScopes?: string[];
  /** SHA-256 of that baseline grant; never persist a second copy of its tokens. */
  excludedScopeBaseline?: { openId: string; tokenVersion: string | null };
  createdAt: number;
}

const pendingLogins = new Map<string, PendingLogin>(); // keyed by state

/** Emulate a daemon with no in-memory pending state; disk state is untouched. */
export function __testOnly_forgetPendingUserTokenLogins(): void {
  pendingLogins.clear();
}

function pendingPath(state: string): string | null {
  return /^[a-f0-9]{64}$/.test(state) ? join(PENDING_DIR, `${state}.json`) : null;
}

/** Persist pending OAuth state so Dashboard and daemon processes can finish
 * each other's authorization flow. Files contain app credentials and are
 * therefore always mode 0600 and removed immediately after consumption. */
function savePendingLogin(pending: PendingLogin): void {
  const path = pendingPath(pending.state);
  if (!path) return;
  mkdirSync(PENDING_DIR, { recursive: true, mode: 0o700 });
  atomicWriteFileSync(path, JSON.stringify(pending), { mode: 0o600 });
}

function loadPendingLoginAtPath(path: string, state: string): PendingLogin | null {
  try {
    const pending = JSON.parse(readFileSync(path, 'utf8')) as PendingLogin;
    if (pending.state !== state || Date.now() - pending.createdAt > 5 * 60_000) return null;
    return pending;
  } catch {
    return null;
  }
}

function loadPendingLogin(state: string): PendingLogin | null {
  const path = pendingPath(state);
  return path ? loadPendingLoginAtPath(path, state) : null;
}

function removePendingLogin(state: string): void {
  const path = pendingPath(state);
  if (!path) return;
  try { unlinkSync(path); } catch { /* already absent */ }
}

/** The persisted file is authoritative across processes. A memory entry must
 * not resurrect a state another process already consumed or cancelled. */
function readValidPendingLogin(state: string): PendingLogin | null {
  const pending = loadPendingLogin(state);
  if (!pending) {
    pendingLogins.delete(state);
    removePendingLogin(state);
    return null;
  }
  return pending;
}

type PendingLoginClaim =
  | { status: 'claimed'; pending: PendingLogin }
  | { status: 'missing' }
  | { status: 'mismatch' };

/** Atomically move the authoritative file out of the shared pending namespace.
 * Exactly one process can win this rename, including when an issuer still has
 * a stale in-memory copy. A mismatched claimant restores the file untouched. */
function claimPendingLogin(state: string, expectedAppId?: string): PendingLoginClaim {
  const path = pendingPath(state);
  if (!path) return { status: 'missing' };
  const claimPath = join(CLAIM_DIR, `${state}-${process.pid}-${randomBytes(6).toString('hex')}`);
  try {
    mkdirSync(CLAIM_DIR, { recursive: true, mode: 0o700 });
    renameSync(path, claimPath);
  } catch {
    return { status: 'missing' };
  }
  const pending = loadPendingLoginAtPath(claimPath, state);
  if (!pending) {
    pendingLogins.delete(state);
    try { unlinkSync(claimPath); } catch { /* already absent */ }
    return { status: 'missing' };
  }
  if (expectedAppId && pending.appId !== expectedAppId) {
    try { renameSync(claimPath, path); }
    catch (error) {
      // Keep the claimed file for recovery rather than destroying another app's state.
      logger.warn(`[user-token] failed to restore OAuth pending for ${state.slice(0, 8)}: ${error instanceof Error ? error.message : String(error)}`);
    }
    return { status: 'mismatch' };
  }
  pendingLogins.delete(state);
  try { unlinkSync(claimPath); }
  catch (error) {
    logger.warn(`[user-token] failed to remove OAuth claim for ${state.slice(0, 8)}: ${error instanceof Error ? error.message : String(error)}`);
  }
  return { status: 'claimed', pending };
}

function cancellationPath(state: string): string | null {
  return /^[a-f0-9]{64}$/.test(state) ? join(CANCEL_DIR, `${state}.json`) : null;
}

/** A secret-free, cross-process tombstone for an origin/policy cancellation. */
function cancelAuthorizationCodeState(state: string): void {
  const path = cancellationPath(state);
  if (!path) return;
  try {
    mkdirSync(CANCEL_DIR, { recursive: true, mode: 0o700 });
    atomicWriteFileSync(path, JSON.stringify({ state, cancelledAt: Date.now() }), { mode: 0o600 });
  } catch (error) {
    // The next callback still has the deadline guard, but an unwritable
    // tombstone must be visible rather than silently weakening cancellation.
    logger.warn(`[user-token] failed to persist OAuth cancellation for ${state.slice(0, 8)}: ${error instanceof Error ? error.message : String(error)}`);
  }
}

function isAuthorizationCodeStateCancelled(state: string): boolean {
  const path = cancellationPath(state);
  if (!path) return false;
  try {
    const record = JSON.parse(readFileSync(path, 'utf8')) as { state?: string };
    return record.state === state;
  } catch {
    // An unreadable tombstone is fail-closed: random state collision is already
    // negligible, and cleanup never needs to resurrect an active login.
    return existsSync(path);
  }
}

// Real Dashboard callbacks are fanned back into the owning daemon over IPC, so
// this in-memory check closes the gap before a background poll can persist the
// cancellation tombstone. The file remains the cross-process fallback.
const authorizationOriginChecks = new Map<string, () => boolean>();
function authorizationCodeStateBlocked(state: string): boolean {
  const isCurrent = authorizationOriginChecks.get(state);
  if (isCurrent && !isCurrent()) {
    cancelAuthorizationCodeState(state);
    return true;
  }
  return isAuthorizationCodeStateCancelled(state);
}

function cleanupAuthorizationCancellations(): void {
  try {
    for (const name of readdirSync(CANCEL_DIR)) {
      if (!/^[a-f0-9]{64}\.json$/.test(name)) continue;
      const path = join(CANCEL_DIR, name);
      try {
        const record = JSON.parse(readFileSync(path, 'utf8')) as { cancelledAt?: number };
        if (!Number.isFinite(record.cancelledAt) || Date.now() - record.cancelledAt! > 24 * 60 * 60_000) unlinkSync(path);
      } catch { /* retain malformed entries: fail closed for their exact state */ }
    }
  } catch { /* directory absent */ }
}

/**
 * Terminal callback failures are state-keyed, secret-free completion signals.
 * The token file remains the success signal; this parallel file lets a waiter
 * in the issuing process settle after code exchange or identity verification
 * fails in another process. Pre-exchange local preflight failures never write it.
 */
function authorizationFailurePath(state: string): string | null {
  return /^[a-f0-9]{64}$/.test(state) ? join(FAILURE_DIR, `${state}.json`) : null;
}

function recordAuthorizationCodeFailure(state: string, error: string): void {
  const path = authorizationFailurePath(state);
  if (!path) return;
  try {
    mkdirSync(FAILURE_DIR, { recursive: true, mode: 0o700 });
    atomicWriteFileSync(path, JSON.stringify({ state, error, failedAt: Date.now() }), { mode: 0o600 });
  } catch (writeError) {
    logger.warn(`[user-token] failed to persist OAuth failure for ${state.slice(0, 8)}: ${writeError instanceof Error ? writeError.message : String(writeError)}`);
  }
}

function readAuthorizationCodeFailure(state: string): string | null {
  const path = authorizationFailurePath(state);
  if (!path) return null;
  try {
    const record = JSON.parse(readFileSync(path, 'utf8')) as { state?: string; error?: string; failedAt?: number };
    if (record.state !== state || typeof record.error !== 'string' || !record.error) return null;
    if (!Number.isFinite(record.failedAt) || Date.now() - record.failedAt! > 24 * 60 * 60_000) return null;
    return record.error;
  } catch {
    return null;
  }
}

function removeAuthorizationCodeFailure(state: string): void {
  const path = authorizationFailurePath(state);
  if (!path) return;
  try { unlinkSync(path); } catch { /* already absent */ }
}

function cleanupAuthorizationFailures(): void {
  try {
    for (const name of readdirSync(FAILURE_DIR)) {
      if (!/^[a-f0-9]{64}\.json$/.test(name)) continue;
      const path = join(FAILURE_DIR, name);
      try {
        const record = JSON.parse(readFileSync(path, 'utf8')) as { failedAt?: number };
        if (!Number.isFinite(record.failedAt) || Date.now() - record.failedAt! > 24 * 60 * 60_000) unlinkSync(path);
      } catch { /* malformed terminal markers are not trusted */ }
    }
  } catch { /* directory absent */ }
}

function cleanupAuthorizationClaims(): void {
  try {
    for (const name of readdirSync(CLAIM_DIR)) {
      if (!/^[a-f0-9]{64}-\d+-[a-f0-9]{12}$/.test(name)) continue;
      const path = join(CLAIM_DIR, name);
      // Claimed files keep the original five-minute authorization lifetime.
      // A process crash cannot make them a fresh retry or a permanent secret residue.
      if (!loadPendingLoginAtPath(path, name.slice(0, 64))) {
        try { unlinkSync(path); } catch { /* already absent */ }
      }
    }
  } catch { /* directory absent */ }
}

function cleanupPendingLogins(): void {
  try {
    for (const name of readdirSync(PENDING_DIR)) {
      const state = name.endsWith('.json') ? name.slice(0, -5) : '';
      const pending = loadPendingLogin(state);
      if (!pending) removePendingLogin(state);
    }
  } catch { /* directory absent */ }
}

// ─── Token I/O ────────────────────────────────────────────────────────────────

function loadTokenFromPath(path: string): TokenStore | null {
  try {
    return JSON.parse(readFileSync(path, 'utf-8'));
  } catch {
    return null;
  }
}

function saveTokenForAppUnlocked(token: TokenStore, appId: string, openId?: string): void {
  const path = tokenPathForApp(appId, openId);
  const dir = dirname(path);
  if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
  // 0600：OAuth token 是密钥，且原子写每次重建文件，不传 mode 会把用户
  // 手动收紧过的权限在自动刷新时悄悄改回 0644。
  atomicWriteFileSync(path, JSON.stringify(token, null, 2), { mode: 0o600 });
}

interface TokenReplacementResult {
  saved: boolean;
  token: TokenStore;
  droppedScopes: string[];
  superseded: boolean;
  /** The file is gone, or this login's epoch was revoked. Do not keep the in-memory token. */
  absent?: boolean;
  /** A caller-specific final guard (deadline/cancellation/origin) refused the write. */
  guardRefused?: boolean;
  /** Exact source selected for a superseded token, when refresh needs to retry it. */
  sourcePath?: string;
}

type TokenReplacementPolicy = 'authorization' | 'refresh';

function sameTokenVersion(left: TokenStore, right: TokenStore): boolean {
  return left.access_token === right.access_token
    && left.refresh_token === right.refresh_token
    && left.expires_at === right.expires_at
    && left.refresh_expires_at === right.refresh_expires_at
    && left.scope === right.scope;
}

function tokenAuthorizationBaseline(token: TokenStore | undefined): string | null {
  if (!token) return null;
  return createHash('sha256').update(JSON.stringify([
    token.access_token, token.refresh_token, token.expires_at, token.refresh_expires_at,
    token.scope, [...(token.onDemandScopes ?? [])].sort(),
  ])).digest('hex');
}

/**
 * The only token-file writer. The lock makes the final re-read, monotonic
 * scope check and atomic rename one cross-process critical section shared by
 * daemon, dashboard and refresh paths.
 *
 * `expected` is used by refresh: if another process replaced the credential
 * while the network request was in flight, the fresh on-disk token wins.
 */
function replaceTokenForApp(
  token: TokenStore,
  appId: string,
  brand: Brand,
  openId?: string,
  expected?: TokenStore,
  policy: TokenReplacementPolicy = 'authorization',
  epoch?: number,
  beforeWrite?: () => boolean,
  expectedPath?: string,
  allowedDroppedScopes?: { scopes: readonly string[]; openId: string; tokenVersion: string | null },
): TokenReplacementResult {
  const path = tokenPathForApp(appId, openId);
  const dir = dirname(path);
  if (!existsSync(dir)) mkdirSync(dir, { recursive: true, mode: 0o700 });
  return withFileLockSync(path, () => {
    if (beforeWrite && !beforeWrite()) {
      return { saved: false, token, droppedScopes: [], superseded: true, guardRefused: true };
    }
    if (isUsableOpenId(openId) && epoch !== undefined && readUserTokenEpochUnlocked(appId, openId) !== epoch) {
      return {
        saved: false,
        token,
        droppedScopes: [],
        superseded: true,
        absent: true,
      };
    }
    // Refresh compares the exact file selected by the initial read. Falling
    // back to another legacy file here would resurrect a deleted credential.
    const current = expectedPath
      ? loadExactTokenForApp(expectedPath, appId, brand, openId)
      : loadTokenForApp(appId, brand, openId);
    // Refresh must not recreate a file a revoke deleted while the network
    // request was in flight. `expected && !current` used to fall through and save.
    if (expected && !current) {
      return {
        saved: false,
        token,
        droppedScopes: [],
        superseded: true,
        absent: true,
        sourcePath: expectedPath,
      };
    }
    // A legacy global file is migrated to the per-app target on refresh. A new
    // authorization may have created that target in the meantime; once the
    // exact source is proven present, the app-specific target is authoritative.
    if (expected && current && expectedPath && expectedPath !== path) {
      const target = loadExactTokenForApp(path, appId, brand, openId);
      if (target && !sameTokenVersion(target.token, expected)) {
        return {
          saved: false,
          token: target.token,
          droppedScopes: [],
          superseded: true,
          sourcePath: path,
        };
      }
    }
    if (expected && current && !sameTokenVersion(current.token, expected)) {
      return {
        saved: false,
        token: current.token,
        droppedScopes: [],
        superseded: true,
        sourcePath: expectedPath,
      };
    }
    const replacementScopes = new Set(splitScopes(token.scope));
    const droppedScopes = splitScopes(current?.token.scope)
      .filter(scope => !replacementScopes.has(scope));
    if (policy === 'authorization') {
      // 旧 token 里随默认集带来的按需权限，后续授权不再连带申请，新 token 不带它不算降权；
      // 本人显式授权过的（记在 onDemandScopes）照样受保护——包括授权期间才拿到的那份。
      const marked = current?.token.onDemandScopes ?? [];
      const allowedDropped = new Set(allowedDroppedScopes
        && allowedDroppedScopes.openId === openId
        && allowedDroppedScopes.tokenVersion === tokenAuthorizationBaseline(current?.token)
        ? allowedDroppedScopes.scopes : []);
      const blocking = droppedScopes.filter(scope => !allowedDropped.has(scope)
        && (!ON_DEMAND_USER_SCOPES.includes(scope) || marked.includes(scope)));
      if (blocking.length > 0) {
        return {
          saved: false,
          token: current!.token,
          droppedScopes: blocking,
          superseded: false,
        };
      }
      if (droppedScopes.length > 0) {
        logger.info(`[user-token] ${appId}: 授权未再申请默认集带来的按需权限，新 token 不含 ${droppedScopes.join(' ')}`);
      }
    }
    // 旧 pending 可能没有 onDemandScopes（升级前发起，或较早的授权流程），但它后完成时
    // 不能把当前 token 上较新的显式授权标记擦掉。只继承 replacement 实际保留的 scope：
    // 无标记的旧默认集不会凭空获得标记，刷新降权时也不会把已丢 scope 重新标回。
    const inheritedOnDemandScopes = (current?.token.onDemandScopes ?? []).filter(scope =>
      ON_DEMAND_USER_SCOPES.includes(scope)
      && replacementScopes.has(scope)
      && !token.onDemandScopes?.includes(scope));
    const replacementToken = inheritedOnDemandScopes.length > 0
      ? { ...token, onDemandScopes: [...(token.onDemandScopes ?? []), ...inheritedOnDemandScopes] }
      : token;
    saveTokenForAppUnlocked(replacementToken, appId, openId);
    return { saved: true, token: replacementToken, droppedScopes, superseded: false };
  }, { maxWaitMs: 30_000 });
}

function isValid(isoDate: string): boolean {
  if (!isoDate) return false;
  return Date.now() + BUFFER_MS < new Date(isoDate).getTime();
}

function accessTokenUsable(token: TokenStore): boolean {
  return !!token.access_token && isValid(token.expires_at);
}

/**
 * 一个落盘 token 是否真的属于本次请求的 (appId, brand)。除文件名外，**再校验文件
 * 内容里的 appId/brand**（Codex review hardening）——防止 per-app 文件被改名 / 手动
 * 误编辑 / 旧迁移残留导致拿错域的 token：
 *   - 未标 appId（升级前的旧单文件）→ 仅当请求 feishu 时认领（彼时只有 feishu 单 bot）
 *   - 标了 appId → 必须同 appId；若也标了 brand，则必须同 brand
 */
function tokenMatches(t: TokenStore, appId: string, brand: Brand): boolean {
  if (t.appId === undefined) return brand === 'feishu';
  if (t.appId !== appId) return false;
  if (t.brand !== undefined && t.brand !== brand) return false;
  return true;
}

/**
 * 取指定 app 的 token。
 *
 * 传 `openId`（按人取，trigger-user 鉴权的主路径）：**只认属于那个人的文件**。
 * per-person 文件的内容 `openId` 也要复核；per-app / 单文件这类未标注归属的旧
 * 文件一律不认领 —— 无法证明它属于谁，拿来当某人的凭证就是静默的身份错配。
 *
 * 不传 `openId`（bot 级取，旧行为）：per-app 文件 → 旧单文件，都过
 * {@link tokenMatches} 校验（文件名 + 内容双重把关）。
 *
 * `allowUnattributed` 是给「owner 个人功能」开的一道窄口子（见
 * {@link resolveOwnerUserToken}），普通按人取绝不能打开。
 */
function loadExactTokenForApp(
  path: string,
  appId: string,
  brand: Brand,
  openId?: string,
): LoadedTokenStore | null {
  const token = loadTokenFromPath(path);
  if (!token || !tokenMatches(token, appId, brand)) return null;
  if (isUsableOpenId(openId) && token.openId !== openId) return null;
  return { token, source: 'botmux(exact)', path };
}

function loadTokenForApp(
  appId: string,
  brand: Brand,
  openId?: string,
  allowUnattributed = false,
): LoadedTokenStore | null {
  if (isUsableOpenId(openId)) {
    const path = tokenPathForApp(appId, openId);
    const perPerson = loadExactTokenForApp(path, appId, brand, openId);
    if (perPerson) return { token: perPerson.token, source: 'botmux', path };
    if (!allowUnattributed) return null;
    // 落到下面的 per-app / legacy 查找。
  }
  const perAppPath = tokenPathForApp(appId);
  const perApp = loadTokenFromPath(perAppPath);
  if (perApp && tokenMatches(perApp, appId, brand)) return { token: perApp, source: 'botmux', path: perAppPath };
  const legacy = loadTokenFromPath(LEGACY_TOKEN_PATH);
  if (legacy && tokenMatches(legacy, appId, brand)) return { token: legacy, source: 'botmux(legacy)', path: LEGACY_TOKEN_PATH };
  return null;
}

function reportedExpiry(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  if (!trimmed || !Number.isFinite(Date.parse(trimmed))) return undefined;
  return trimmed;
}

/**
 * Whether this person has a usable legacy bot-app user token, plus the expiry
 * times stored beside it.
 *
 * Strictly that person's file: an unusable open_id does not fall through to
 * the unattributed per-app token, and the result never includes access or
 * refresh token contents. A still-refreshable access token counts as
 * authorized — the same rule as {@link getTokenStatus}.
 */
export function userTokenAuthState(
  appId: string,
  brand: Brand = 'feishu',
  openId?: string,
): { state: 'authorized' | 'needs-login' | 'unknown'; expiresAt?: string; refreshExpiresAt?: string } {
  if (!isUsableOpenId(openId)) return { state: 'unknown' };
  try {
    const loaded = loadTokenForApp(appId, brand, openId);
    if (!loaded) return { state: 'needs-login' };
    const { token } = loaded;
    const accessValid = isValid(token.expires_at);
    const refreshValid = isValid(token.refresh_expires_at) || (!token.refresh_expires_at && !!token.refresh_token);
    const expiresAt = reportedExpiry(token.expires_at);
    const refreshExpiresAt = reportedExpiry(token.refresh_expires_at);
    return {
      state: accessValid || refreshValid ? 'authorized' : 'needs-login',
      ...(expiresAt ? { expiresAt } : {}),
      ...(refreshExpiresAt ? { refreshExpiresAt } : {}),
    };
  } catch {
    return { state: 'unknown' };
  }
}

export interface UserTokenScopeCheckResult {
  state: 'ready' | 'missing' | 'needs_login' | 'unknown';
  grantedScopes: string[];
  missingScopes: string[];
  expiresAt?: string;
  refreshExpiresAt?: string;
}

/**
 * Pure read-only check of whether this person's local bot-app OAuth grant is
 * still usable (active or refreshable) and records every requested scope.
 *
 * Strictly per-person and fail-closed:
 * - An unusable open_id never falls through to an unattributed per-app file.
 * - A token whose stored `scope` metadata is absent/empty reports `unknown`
 *   rather than assuming scopes are present.
 * - Never triggers network refresh, never mutates disk, and never returns
 *   access/refresh token contents or unrelated granted scopes.
 */
export function checkUserTokenScopes(
  appId: string,
  brand: Brand = 'feishu',
  openId: string | undefined,
  requiredScopes: readonly string[],
): UserTokenScopeCheckResult {
  const required = [...new Set(requiredScopes.filter(scope => typeof scope === 'string' && scope.length > 0))];
  if (!isUsableOpenId(openId)) {
    return { state: 'unknown', grantedScopes: [], missingScopes: required };
  }
  try {
    const loaded = loadTokenForApp(appId, brand, openId);
    if (!loaded) {
      return { state: 'needs_login', grantedScopes: [], missingScopes: required };
    }
    const { token } = loaded;
    // Expiry timestamps alone are not enough: a hand-edited or partially
    // written file can carry a future expires_at with no credential material.
    // resolveUserToken() then yields an empty access token, so reporting ready
    // would make the CLI exit 0 for a token that cannot be used.
    const hasAccessToken = typeof token.access_token === 'string' && token.access_token.length > 0;
    const hasRefreshToken = typeof token.refresh_token === 'string' && token.refresh_token.length > 0;
    // Mirror resolveTokenStoreFrom(): it short-circuits on a valid expires_at
    // regardless of access material, and otherwise enters the refresh branch.
    const accessExpiryValid = isValid(token.expires_at);
    const accessValid = hasAccessToken && accessExpiryValid;
    const refreshMetadataValid = hasRefreshToken
      && (isValid(token.refresh_expires_at) || !token.refresh_expires_at);
    // Refresh rescues any record whose access expiry is not valid (present but
    // expired access, or empty access with a past expiry) when refresh material
    // is usable. It must NOT rescue the inconsistent shape where expires_at is
    // still valid but access_token is empty: the resolver short-circuits there
    // and hands back an empty access token instead of refreshing.
    const refreshOnly = !accessExpiryValid && refreshMetadataValid;
    if (!accessValid && !refreshOnly) {
      return { state: 'needs_login', grantedScopes: [], missingScopes: required };
    }
    const expiresAt = reportedExpiry(token.expires_at);
    const refreshExpiresAt = reportedExpiry(token.refresh_expires_at);
    const storedScopes = splitScopes(token.scope);
    if (storedScopes.length === 0) {
      return {
        state: 'unknown',
        grantedScopes: [],
        missingScopes: required,
        ...(expiresAt ? { expiresAt } : {}),
        ...(refreshExpiresAt ? { refreshExpiresAt } : {}),
      };
    }
    const isGranted = (scope: string) => storedScopes.some(granted => larkScopeSatisfies(scope, granted));
    const grantedScopes = required.filter(isGranted);
    const missingScopes = required.filter(scope => !isGranted(scope));
    return {
      state: missingScopes.length === 0 ? 'ready' : 'missing',
      grantedScopes,
      missingScopes,
      ...(expiresAt ? { expiresAt } : {}),
      ...(refreshExpiresAt ? { refreshExpiresAt } : {}),
    };
  } catch {
    return { state: 'unknown', grantedScopes: [], missingScopes: required };
  }
}

export interface UserTokenMetadataSnapshot {
  exists: boolean;
  accessValid: boolean;
  refreshValid: boolean;
  hasScopeMetadata: boolean;
  grantedRequiredScopes: string[];
  missingRequiredScopes: string[];
  explicitlyRequestedOnDemand: boolean;
  authEpoch: number;
  expiresAt?: string;
  refreshExpiresAt?: string;
  userName?: string;
}

/**
 * Pure read-only inspection of one person's local bot-app token metadata.
 *
 * Strictly per-person (never falls back to unattributed per-app/legacy files),
 * performs zero network I/O, never mutates disk, and NEVER exposes access or
 * refresh token material or unrelated granted scopes.
 */
export function inspectUserTokenMetadata(
  appId: string,
  brand: Brand = 'feishu',
  openId: string | undefined,
  requiredScopes: readonly string[],
): UserTokenMetadataSnapshot | null {
  if (!isUsableOpenId(openId)) return null;
  const required = [...new Set(requiredScopes.filter(scope => typeof scope === 'string' && scope.length > 0))];
  const authEpoch = readUserTokenEpoch(appId, openId);
  try {
    const loaded = loadTokenForApp(appId, brand, openId);
    if (!loaded) {
      return {
        exists: false,
        accessValid: false,
        refreshValid: false,
        hasScopeMetadata: false,
        grantedRequiredScopes: [],
        missingRequiredScopes: required,
        explicitlyRequestedOnDemand: false,
        authEpoch,
      };
    }
    const { token } = loaded;
    const hasAccessToken = typeof token.access_token === 'string' && token.access_token.length > 0;
    const hasRefreshToken = typeof token.refresh_token === 'string' && token.refresh_token.length > 0;
    const accessExpiryValid = isValid(token.expires_at);
    const accessValid = hasAccessToken && accessExpiryValid;
    const refreshMetadataValid = hasRefreshToken
      && (isValid(token.refresh_expires_at) || !token.refresh_expires_at);
    const refreshValid = !accessExpiryValid && refreshMetadataValid;
    const storedScopes = splitScopes(token.scope);
    const hasScopeMetadata = storedScopes.length > 0;
    const isGranted = (scope: string) => storedScopes.some(granted => larkScopeSatisfies(scope, granted));
    const grantedRequiredScopes = hasScopeMetadata ? required.filter(isGranted) : [];
    const missingRequiredScopes = hasScopeMetadata ? required.filter(scope => !isGranted(scope)) : required;
    const onDemand = token.onDemandScopes ?? [];
    const explicitlyRequestedOnDemand = required.every(scope =>
      !ON_DEMAND_USER_SCOPES.includes(scope) || onDemand.includes(scope));
    const expiresAt = reportedExpiry(token.expires_at);
    const refreshExpiresAt = reportedExpiry(token.refresh_expires_at);
    const userName = typeof token.userName === 'string' && token.userName.trim() ? token.userName.trim() : undefined;
    return {
      exists: true,
      accessValid,
      refreshValid,
      hasScopeMetadata,
      grantedRequiredScopes,
      missingRequiredScopes,
      explicitlyRequestedOnDemand,
      authEpoch,
      ...(expiresAt ? { expiresAt } : {}),
      ...(refreshExpiresAt ? { refreshExpiresAt } : {}),
      ...(userName ? { userName } : {}),
    };
  } catch {
    return null;
  }
}

/**
 * 这个 app 下所有已授权的人。用于 Dashboard 的「已授权 N 人」与 /login status。
 * 只读文件名与内容里的归属字段，**不返回任何 token 内容**。
 */
export function listAuthorizedUsers(
  appId: string,
  brand: Brand = 'feishu',
): Array<{ openId: string; userName?: string; expiresAt: string; refreshExpiresAt: string }> {
  const out: Array<{ openId: string; userName?: string; expiresAt: string; refreshExpiresAt: string }> = [];
  let names: string[];
  try { names = readdirSync(TOKEN_DIR); } catch { return out; }
  const prefix = `user-token-${appId}-`;
  for (const name of names) {
    if (!name.startsWith(prefix) || !name.endsWith('.json')) continue;
    const token = loadTokenFromPath(join(TOKEN_DIR, name));
    if (!token || !isUsableOpenId(token.openId) || !tokenMatches(token, appId, brand)) continue;
    out.push({
      openId: token.openId,
      ...(token.userName ? { userName: token.userName } : {}),
      expiresAt: token.expires_at ?? '',
      refreshExpiresAt: token.refresh_expires_at ?? '',
    });
  }
  return out;
}

/**
 * 这个人授权时留下的显示名，没有就返回 undefined。
 *
 * 只读归属字段，不碰 token 内容，也不触发刷新——调用点是「命令被拒」的错误文案，
 * 那里只需要一个能让人对上号的名字，拿不到就退回 open_id。
 */
export function lookupAuthorizedUserName(
  appId: string,
  openId: string,
  brand: Brand = 'feishu',
): string | undefined {
  if (!isUsableOpenId(openId)) return undefined;
  const token = loadTokenFromPath(tokenPathForApp(appId, openId));
  if (!token || !tokenMatches(token, appId, brand)) return undefined;
  return token.userName;
}

/**
 * Delete this person's token for this app and bump the epoch so an in-flight
 * refresh, device poll, or OAuth callback cannot write it back.
 *
 * Only the per-person file is removed. The legacy per-app file and
 * `user-token.json` have no provable owner and stay. The epoch file stays too:
 * it is what makes the next write fail.
 */
export function clearUserToken(appId: string, brand: Brand, openId: string): boolean {
  if (!isUsableOpenId(openId) || !APP_ID_RE.test(appId)) return false;
  const path = tokenPathForApp(appId, openId);
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  return withFileLockSync(path, () => {
    const next = readUserTokenEpochUnlocked(appId, openId) + 1;
    writeUserTokenEpochUnlocked(appId, openId, next);
    const current = loadTokenFromPath(path);
    if (!current || current.openId !== openId || !tokenMatches(current, appId, brand)) return false;
    try { unlinkSync(path); } catch { /* already absent */ }
    return !existsSync(path);
  }, { maxWaitMs: 30_000 });
}

/** Revoke a legacy per-app token only after a trusted open_id→person mapping
 * proves its owner. The cutoff preserves an explicit login made after logout
 * all. `beforeRevoke` runs under the token lock so the caller can fence the
 * corresponding published CLI identities before the token epoch advances. */
export function revokeLegacyUserTokenForKnownOwner(
  appId: string, openId: string, cutoffMs: number, beforeRevoke?: () => void,
): boolean {
  if (!isUsableOpenId(openId) || !APP_ID_RE.test(appId)) return false;
  const path = tokenPathForApp(appId, openId);
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  return withFileLockSync(path, () => {
    const current = loadTokenFromPath(path);
    if (!current || current.openId !== openId || (current.appId !== undefined && current.appId !== appId)) return false;
    const startedAt = current.authorizationStartedAt;
    // Only an explicitly post-tombstone flow is safe to keep. A newer mtime
    // can equally be a pre-logout callback/poll/refresh completing late.
    if (typeof startedAt === 'number' && Number.isFinite(startedAt) && startedAt > cutoffMs) return false;
    beforeRevoke?.();
    writeUserTokenEpochUnlocked(appId, openId, readUserTokenEpochUnlocked(appId, openId) + 1);
    try { unlinkSync(path); } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
    return true;
  }, { maxWaitMs: 30_000 });
}

function effectiveClientAssertion(
  appId: string,
  explicit?: LarkClientAssertionConfig,
): LarkClientAssertionConfig | undefined {
  if (hostedOAuthAppMarked(appId)) return undefined;
  return explicit ?? registeredClientAssertionFor(appId);
}

function hostedOAuthRequired(
  appId: string,
  appSecret: string,
  clientAssertion?: LarkClientAssertionConfig,
): boolean {
  if (hostedOAuthAppMarked(appId)) return true;
  if (effectiveClientAssertion(appId, clientAssertion)) return false;
  return appSecret === '';
}

function requireHostedOAuthTransport(appId: string) {
  const transport = hostedOAuthTransportFor(appId);
  if (!transport) throw hostedOAuthUnavailableError();
  return transport;
}

// ─── Token refresh ────────────────────────────────────────────────────────────

function refreshTokenUsable(token: TokenStore): boolean {
  return !!token.refresh_token
    && (isValid(token.refresh_expires_at) || (!token.refresh_expires_at && !!token.refresh_token));
}

type RefreshDiskAction =
  | { kind: 'return'; token: TokenStore; path: string }
  | { kind: 'refresh'; token: TokenStore; rotated: boolean; path: string }
  | { kind: 'deny' };

/**
 * Re-read the exact credential under its normal replacement lock. No network
 * request runs in this lock: it only decides whether the in-memory version is
 * still the one that may be refreshed. A revoke/deletion always wins.
 */
function recheckTokenForRefresh(
  token: TokenStore,
  sourcePath: string,
  appId: string,
  brand: Brand,
  authEpoch: number | undefined,
): RefreshDiskAction {
  const openId = token.openId;
  const dir = dirname(sourcePath);
  if (!existsSync(dir)) mkdirSync(dir, { recursive: true, mode: 0o700 });
  return withFileLockSync(sourcePath, () => {
    if (isUsableOpenId(openId) && authEpoch !== undefined
      && readUserTokenEpochUnlocked(appId, openId) !== authEpoch) {
      return { kind: 'deny' };
    }
    const current = loadExactTokenForApp(sourcePath, appId, brand, openId);
    if (!current) return { kind: 'deny' };
    const actionFor = (selected: LoadedTokenStore, path: string): RefreshDiskAction => {
      if (!sameTokenVersion(selected.token, token) && accessTokenUsable(selected.token)) {
        return { kind: 'return', token: selected.token, path };
      }
      // Never continue with an old in-memory refresh token after the on-disk
      // offline grant itself has expired or disappeared.
      if (!refreshTokenUsable(selected.token)) return { kind: 'deny' };
      return {
        kind: 'refresh',
        token: selected.token,
        rotated: selected.token.refresh_token !== token.refresh_token,
        path,
      };
    };
    const migrationPath = tokenPathForApp(appId, openId);
    if (sourcePath !== migrationPath) {
      // The exact legacy source must still exist (checked above), but a
      // competitor may already have migrated this app to its own file. That
      // app-specific target is the winner, not a fallback to another file.
      const migrated = loadExactTokenForApp(migrationPath, appId, brand, openId);
      if (migrated && !sameTokenVersion(migrated.token, token)) {
        return actionFor(migrated, migrationPath);
      }
    }
    return actionFor(current, sourcePath);
  }, { maxWaitMs: 30_000 });
}

async function requestRemoteRefresh(
  token: TokenStore,
  appId: string,
  appSecret: string,
  brand: Brand,
  signal: AbortSignal | undefined,
  openApiBaseUrl: string | undefined,
  hostedTransport: HostedOAuthTransport | undefined,
  assertionConfig: LarkClientAssertionConfig | undefined,
): Promise<{ ok: boolean; status: number; data: TokenResponse }> {
  if (hostedTransport) {
    const result = await hostedTransport.refresh({
      appId, brand, refreshToken: token.refresh_token,
      ...(openApiBaseUrl ? { openApiBaseUrl } : {}), ...(signal ? { signal } : {}),
    });
    return { ok: result.ok, status: result.status, data: result.body };
  }
  if (assertionConfig) {
    const result = await postOAuthWithClientAuth<TokenResponse>({
      auth: { appId, brand, openApiBaseUrl, clientAssertion: assertionConfig },
      body: {
        grant_type: 'refresh_token',
        refresh_token: token.refresh_token,
        client_id: appId,
      },
      encoding: 'json',
      signal,
    });
    return { ok: result.ok, status: result.status, data: result.body };
  }
  const res = await fetch(`${larkHosts(brand, openApiBaseUrl).openApi}/open-apis/authen/v2/oauth/token`, {
    method: 'POST',
    ...(signal ? { signal } : {}),
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      grant_type: 'refresh_token',
      refresh_token: token.refresh_token,
      client_id: appId,
      client_secret: appSecret,
    }),
  });
  return { ok: res.ok, status: res.status, data: await res.json() as TokenResponse };
}

class RemoteRefreshRejected extends Error {
  constructor(readonly status: number, readonly data: TokenResponse) {
    super('Remote user token refresh rejected');
    this.name = 'RemoteRefreshRejected';
  }
}

// Never log arbitrary provider/transport strings: even an `error` field can
// reflect a newly issued credential. Unknown diagnostics remain classifiable
// without copying their contents.
const OAUTH_REFRESH_DIAGNOSTICS = new Set([
  'access_denied', 'authorization_pending', 'expired_token', 'invalid_client',
  'invalid_grant', 'invalid_request', 'slow_down', 'unauthorized_client',
  'unsupported_grant_type',
]);
const SYSTEM_REFRESH_DIAGNOSTICS = new Set([
  'EAI_AGAIN', 'ECONNABORTED', 'ECONNREFUSED', 'ECONNRESET', 'EPIPE',
  'ETIMEDOUT', 'ENOTFOUND', 'UND_ERR_BODY_TIMEOUT', 'UND_ERR_CONNECT_TIMEOUT',
  'UND_ERR_HEADERS_TIMEOUT',
]);
const REFRESH_ERROR_NAMES = new Set([
  'AbortError', 'Error', 'FileLockTimeoutError', 'SyntaxError', 'TimeoutError', 'TypeError',
]);

function allowlistedDiagnostic(value: unknown, allowed: ReadonlySet<string>): string | undefined {
  if (typeof value !== 'string' || !value) return undefined;
  return allowed.has(value) ? value : 'unrecognized';
}

function logRefreshFailure(error: unknown): void {
  const rejected = error instanceof RemoteRefreshRejected ? error : undefined;
  const rawStatus = rejected?.status ?? (error as { httpStatus?: unknown } | null)?.httpStatus;
  const status = typeof rawStatus === 'number' && Number.isInteger(rawStatus)
    && rawStatus >= 100 && rawStatus <= 599 ? rawStatus : undefined;
  const providerCode = allowlistedDiagnostic(rejected?.data?.error, OAUTH_REFRESH_DIAGNOSTICS);
  const systemCode = allowlistedDiagnostic((error as { code?: unknown } | null)?.code, SYSTEM_REFRESH_DIAGNOSTICS);
  const errorName = allowlistedDiagnostic((error as { name?: unknown } | null)?.name, REFRESH_ERROR_NAMES);
  const detail = [
    status !== undefined ? `http=${status}` : undefined,
    providerCode ? `oauth_error=${providerCode}` : undefined,
    systemCode ? `system_error=${systemCode}` : undefined,
    !rejected && errorName ? `error_type=${errorName}` : undefined,
  ].filter(Boolean).join(' ');
  logger.debug(`[user-token] Refresh failed${detail ? ` (${detail})` : ''}`);
}

async function refreshToken(
  token: TokenStore,
  sourcePath: string,
  appId: string,
  appSecret: string,
  brand: Brand = 'feishu',
  signal?: AbortSignal,
  openApiBaseUrl?: string,
  clientAssertion?: LarkClientAssertionConfig,
): Promise<TokenStore | null> {
  const authEpoch = isUsableOpenId(token.openId) ? readUserTokenEpoch(appId, token.openId) : undefined;
  // Configuration/transport absence is a deterministic hosted boundary error;
  // keep it outside the legacy network catch so it remains diagnosable.
  const assertionConfig = effectiveClientAssertion(appId, clientAssertion);
  const hostedTransport = hostedOAuthRequired(appId, appSecret, assertionConfig)
    ? requireHostedOAuthTransport(appId) : undefined;

  // Another process may have completed the rotation between the caller's first
  // unlocked read and this refresh. Prefer its valid credential instead of
  // consuming the old refresh token again.
  let before: RefreshDiskAction;
  try {
    before = recheckTokenForRefresh(token, sourcePath, appId, brand, authEpoch);
  } catch (error) {
    logRefreshFailure(error);
    return null;
  }
  if (before.kind === 'return') return before.token;
  if (before.kind === 'deny') return null;

  let candidate = before.token;
  let candidatePath = before.path;
  let retryUsed = false;
  while (true) {
    try {
      const result = await requestRemoteRefresh(
        candidate, appId, appSecret, brand, signal, openApiBaseUrl, hostedTransport, assertionConfig,
      );
      if (!result.ok || result.data.error || !result.data.access_token) {
        throw new RemoteRefreshRejected(result.status, result.data);
      }
      signal?.throwIfAborted();

      const now = new Date();
      const updated: TokenStore = {
        access_token: result.data.access_token,
        // A hosted refresh response may omit offline credentials; retain the
        // existing refresh token instead of silently making the next expiry final.
        refresh_token: hostedTransport ? (result.data.refresh_token || candidate.refresh_token) : result.data.refresh_token,
        token_type: result.data.token_type,
        expires_at: new Date(now.getTime() + result.data.expires_in * 1000).toISOString(),
        refresh_expires_at: result.data.refresh_token_expires_in > 0
          ? new Date(now.getTime() + result.data.refresh_token_expires_in * 1000).toISOString()
          : candidate.refresh_expires_at,
        scope: result.data.scope || candidate.scope,
        ...(candidate.authorizationStartedAt !== undefined ? { authorizationStartedAt: candidate.authorizationStartedAt } : {}),
        ...(candidate.authorizationState ? { authorizationState: candidate.authorizationState } : {}),
        appId,
        brand,
        // 归属不因刷新而改变——刷新的是同一个人的 token。旧文件没有 openId 时保持
        // 没有，绝不在这里凭空归属给某个人。
        ...(candidate.openId ? { openId: candidate.openId } : {}),
        ...(candidate.userName ? { userName: candidate.userName } : {}),
        ...onDemandMarker(candidate.onDemandScopes, result.data.scope || candidate.scope),
      };

      const replacement = replaceTokenForApp(
        updated,
        appId,
        brand,
        candidate.openId,
        candidate,
        'refresh',
        authEpoch,
        undefined,
        candidatePath,
      );
      if (replacement.saved) {
        if (replacement.droppedScopes.length > 0) {
          logger.warn(
            `[user-token] Refreshed User Access Token with reduced scopes: `
            + replacement.droppedScopes.join(', '),
          );
        } else {
          logger.info('[user-token] Refreshed User Access Token');
        }
        return replacement.token;
      }
      // Revoked or deleted while the refresh was in flight. The body we just
      // received must not be handed back or written later.
      if (replacement.absent) return null;
      if (accessTokenUsable(replacement.token)) return replacement.token;
      if (!retryUsed && refreshTokenUsable(replacement.token)
        && replacement.token.refresh_token !== candidate.refresh_token) {
        retryUsed = true;
        candidate = replacement.token;
        candidatePath = replacement.sourcePath ?? candidatePath;
        continue;
      }
      return null;
    } catch (error) {
      // The shared signal is aborted only after its last waiter leaves. Never
      // persist or recover work for an abandoned flight.
      if (signal?.aborted) return null;
      logRefreshFailure(error);
      let after: RefreshDiskAction;
      try {
        after = recheckTokenForRefresh(candidate, candidatePath, appId, brand, authEpoch);
      } catch (diskError) {
        logRefreshFailure(diskError);
        return null;
      }
      if (after.kind === 'return') return after.token;
      if (after.kind === 'refresh' && after.rotated && !retryUsed) {
        // A competitor rotated the offline grant but its access token is also
        // unusable. Follow the new grant exactly once; never loop on rotation.
        retryUsed = true;
        candidate = after.token;
        candidatePath = after.path;
        continue;
      }
      return null;
    }
  }
}

interface UserTokenRefreshFlight {
  controller: AbortController;
  promise: Promise<TokenStore | null>;
  waiters: number;
}

const userTokenRefreshFlights = new Map<string, UserTokenRefreshFlight>();

/** Merge only the same app/brand/person. Each caller races its own signal; the
 * shared transport is aborted only after the final waiter has cancelled. */
function refreshTokenSingleFlight(
  token: TokenStore,
  sourcePath: string,
  appId: string,
  appSecret: string,
  brand: Brand,
  signal?: AbortSignal,
  openApiBaseUrl?: string,
  clientAssertion?: LarkClientAssertionConfig,
): Promise<TokenStore | null> {
  signal?.throwIfAborted();
  const openId = isUsableOpenId(token.openId) ? token.openId : '__legacy_app__';
  const key = JSON.stringify([appId, brand, openId]);
  let flight = userTokenRefreshFlights.get(key);
  if (flight?.controller.signal.aborted) {
    userTokenRefreshFlights.delete(key);
    flight = undefined;
  }
  if (!flight) {
    const created: UserTokenRefreshFlight = {
      controller: new AbortController(),
      waiters: 0,
      promise: undefined as unknown as Promise<TokenStore | null>,
    };
    created.promise = refreshToken(
      token, sourcePath, appId, appSecret, brand, created.controller.signal, openApiBaseUrl, clientAssertion,
    );
    flight = created;
    userTokenRefreshFlights.set(key, flight);
    const cleanup = () => {
      if (userTokenRefreshFlights.get(key) === created) userTokenRefreshFlights.delete(key);
    };
    // Use then(on,on), not finally(): the derived promise must not reject without
    // a handler when the deterministic hosted boundary throws.
    void created.promise.then(cleanup, cleanup);
  }
  const joined = flight;
  joined.waiters += 1;

  return new Promise<TokenStore | null>((resolve, reject) => {
    let finished = false;
    const finish = (cancelled: boolean) => {
      if (finished) return;
      finished = true;
      joined.waiters -= 1;
      signal?.removeEventListener('abort', onAbort);
      if (cancelled && joined.waiters === 0) {
        // Retire synchronously: a caller arriving in the same turn as abort()
        // must start a fresh flight, not join this already-doomed promise.
        if (userTokenRefreshFlights.get(key) === joined) userTokenRefreshFlights.delete(key);
        joined.controller.abort(signal?.reason ?? new Error('User token refresh cancelled'));
      }
    };
    const onAbort = () => {
      finish(true);
      reject(signal?.reason ?? new Error('User token refresh cancelled'));
    };
    if (signal) {
      signal.addEventListener('abort', onAbort, { once: true });
      if (signal.aborted) {
        onAbort();
        return;
      }
    }
    joined.promise.then(
      value => { finish(false); resolve(value); },
      error => { finish(false); reject(error); },
    );
  });
}

// ─── Public API: resolve token ────────────────────────────────────────────────

/**
 * Owner 个人功能专用的 token 解析（目前只有飞书「消息分组」标签）。
 *
 * 这类功能操作的是 owner 自己的收件箱侧边栏，bot 没有收件箱，所以它天然只能用
 * owner 本人的 token。与 {@link resolveUserToken} 的严格按人取相比，这里额外接受
 * **未标注归属的旧 per-app 文件**：升级前这些文件事实上就是 owner 自己 /login 写
 * 的，拒绝它们会让存量安装的标签功能在升级后静默失效。
 *
 * 这道口子只对 owner 开：ownerOpenId 由 bot 配置决定，不来自消息，所以不存在
 * 「借用别人凭证」的路径。任何按消息发送者取凭证的地方都必须用
 * {@link resolveUserToken}。
 */
export async function resolveOwnerUserToken(
  appId: string,
  appSecret: string,
  brand: Brand = 'feishu',
  ownerOpenId?: string,
  openApiBaseUrl?: string,
  clientAssertion?: LarkClientAssertionConfig,
): Promise<string | null> {
  return resolveTokenFrom(loadTokenForApp(appId, brand, ownerOpenId, true), appId, appSecret, brand, undefined, openApiBaseUrl, clientAssertion);
}

/** {@link resolveUserToken} / {@link resolveOwnerUserToken} 共用的过期与刷新处理。 */
async function resolveTokenStoreFrom(
  loaded: LoadedTokenStore | null,
  appId: string,
  appSecret: string,
  brand: Brand,
  signal?: AbortSignal,
  openApiBaseUrl?: string,
  clientAssertion?: LarkClientAssertionConfig,
): Promise<TokenStore | null> {
  signal?.throwIfAborted();
  if (!loaded) return null;
  const { token } = loaded;

  if (accessTokenUsable(token)) return token;

  // access_token expired — try refresh
  if (refreshTokenUsable(token)) {
    const refreshed = await refreshTokenSingleFlight(token, loaded.path, appId, appSecret, brand, signal, openApiBaseUrl, clientAssertion);
    signal?.throwIfAborted();
    if (refreshed) return refreshed;
  }

  logger.debug('[user-token] Token expired and refresh_token also expired');
  return null;
}

async function resolveTokenFrom(
  loaded: LoadedTokenStore | null,
  appId: string,
  appSecret: string,
  brand: Brand,
  signal?: AbortSignal,
  openApiBaseUrl?: string,
  clientAssertion?: LarkClientAssertionConfig,
): Promise<string | null> {
  return (await resolveTokenStoreFrom(loaded, appId, appSecret, brand, signal, openApiBaseUrl, clientAssertion))?.access_token ?? null;
}

export interface UserTokenSnapshot {
  accessToken: string;
  /** 与 accessToken 来自同一次 TokenStore 加载/刷新；旧 token 没记 scope 时为 undefined。 */
  scopes?: string[];
}

/**
 * 同时解析 access token 和它的 scope 快照。调用方不能用另一次读盘补 scope：两读之间
 * 另一进程可能换发 token，导致错误分类用的是另一份凭证的元数据。
 */
export async function resolveUserTokenWithScopes(
  appId: string,
  appSecret: string,
  brand: Brand = 'feishu',
  openId?: string,
  signal?: AbortSignal,
  openApiBaseUrl?: string,
  clientAssertion?: LarkClientAssertionConfig,
): Promise<UserTokenSnapshot | null> {
  const resolved = await resolveTokenStoreFrom(loadTokenForApp(appId, brand, openId), appId, appSecret, brand, signal, openApiBaseUrl, clientAssertion);
  if (!resolved) return null;
  const scopes = splitScopes(resolved.scope);
  return { accessToken: resolved.access_token, ...(scopes.length > 0 ? { scopes } : {}) };
}

/**
 * Resolve a valid User Access Token.
 *
 * `openId` 给定时按人取：只接受属于那个人的 token，取不到就返回 null（调用方负责
 * 降级到 bot 身份或提示 /login）。不给时按 bot 取（旧行为），拿这个 app 下任何
 * 已授权的 per-app / 旧单文件 token。
 *
 * Returns access_token string, or null if unavailable.
 */
export async function resolveUserToken(
  appId: string,
  appSecret: string,
  brand: Brand = 'feishu',
  openId?: string,
  signal?: AbortSignal,
  openApiBaseUrl?: string,
  clientAssertion?: LarkClientAssertionConfig,
): Promise<string | null> {
  // 按 (app, 人) 取盘上的 token。不匹配 / 别人的 → null，调用方提示 /login。
  // 这里刻意没有 env 覆盖：一个全局 FEISHU_USER_ACCESS_TOKEN 会绕过整个按人隔离
  // 边界，而且绕过时没有任何痕迹。
  return (await resolveUserTokenWithScopes(appId, appSecret, brand, openId, signal, openApiBaseUrl, clientAssertion))?.accessToken ?? null;
}

// ─── Public API: OAuth login flow ─────────────────────────────────────────────

/**
 * 普通登录只申请消息读取和授权续期。
 * 飞书会校验授权链接里的每个 scope；默认捆绑文档权限会让仅开通消息能力的
 * 应用在授权页直接失败（20027），连基础登录也无法完成。其它能力通过
 * `/login --scope ...` 或专项入口按需追加。对已经授权过的同一用户，再次按需
 * 授权时必须同时带上旧 token 的 scope（按需权限只带本人显式授权过的，见 ON_DEMAND_USER_SCOPES），
 * 否则飞书返回的新 token 会覆盖旧 token，把本次未显式请求的既有能力静默降权。
 */
const DEFAULT_SCOPES = [
  'im:message:readonly',
  'offline_access',
].join(' ');

export { ON_DEMAND_USER_SCOPES, RESOURCE_DOWNLOAD_OAUTH_SCOPES };

function splitScopes(scope: string | undefined): string[] {
  return (scope ?? '').split(/\s+/).filter(Boolean);
}

/** 本次显式申请（或延续）的按需权限里，飞书真正授予了的那些；没有就不写这个字段。 */
function onDemandMarker(requested: readonly string[] | undefined, grantedScope: string | undefined): { onDemandScopes?: string[] } {
  const granted = new Set(splitScopes(grantedScope));
  const kept = ON_DEMAND_USER_SCOPES.filter(scope => requested?.includes(scope) && granted.has(scope));
  return kept.length ? { onDemandScopes: kept } : {};
}

/**
 * Build a monotonic authorization request for one verified app/user pair.
 *
 * The stored token is consulted only through the strict per-user lookup, so
 * Alice's incremental authorization can never inherit Bob's scopes. Token
 * validity is irrelevant here: even an expired access token is authoritative
 * metadata for which scopes must not be dropped by its replacement.
 */
function authorizationScopes(
  appId: string,
  brand: Brand,
  extraScopes: string[],
  openId: string,
  includeDefaultScopes = true,
  existing: LoadedTokenStore | null | undefined = loadTokenForApp(appId, brand, openId),
): string[] {
  return [...new Set([
    ...(includeDefaultScopes ? DEFAULT_SCOPES.split(' ') : []),
    ...extraScopes,
    // 按需权限只延续本人显式授权过的（onDemandScopes），默认集带来的不再连带申请。
    ...splitScopes(existing?.token.scope).filter(scope => !ON_DEMAND_USER_SCOPES.includes(scope)
      || (existing?.token.onDemandScopes ?? []).includes(scope)),
  ])];
}

export type UserAuthorizationPollResult =
  | { status: 'pending' }
  | { status: 'ready'; token: string }
  | {
    status: 'failed';
    error: string;
    /** `authorization_scope_missing` 专用：申请了、但飞书发回的 token 里没有的 scope。 */
    missingScopes?: string[];
    /** `authorization_scope_missing` 专用：应用最新版本是否卡在企业审核（查不到时 state=unknown）。 */
    appVersionReview?: AppVersionReviewLookup;
  };

export interface UserAuthorizationRequest {
  authUrl: string;
  expiresIn: number;
  scopes: string[];
  flow: 'device_code' | 'authorization_code';
  state?: string;
  poll: () => Promise<UserAuthorizationPollResult>;
}

export async function requestUserAuthorization(
  appId: string,
  appSecret: string,
  brand: Brand,
  extraScopes: string[],
  openId: string,
  isCurrent: () => boolean,
  openApiBaseUrl?: string,
  clientAssertion?: LarkClientAssertionConfig,
): Promise<UserAuthorizationRequest> {
  if (!isUsableOpenId(openId) || !isCurrent()) throw new Error('authorization_origin_changed');
  const authEpoch = readUserTokenEpoch(appId, openId);
  const authorizationStartedAt = Date.now();
  const scopes = authorizationScopes(appId, brand, extraScopes, openId);
  const assertionConfig = effectiveClientAssertion(appId, clientAssertion);
  const hostedTransport = hostedOAuthRequired(appId, appSecret, assertionConfig)
    ? requireHostedOAuthTransport(appId) : undefined;
  // Feishu device authorization does not support client_assertion. Do not send
  // a request that is guaranteed to fail; use the same callback-backed flow as
  // /login while retaining the session request's frozen origin and epoch.
  if (assertionConfig) {
    return requestAuthorizationCode(appId, appSecret, brand, extraScopes, openId, isCurrent, openApiBaseUrl, assertionConfig);
  }
  let responseOK: boolean;
  let responseStatus: number;
  let device: HostedOAuthDevicePayload;
  if (hostedTransport) {
    const result = await hostedTransport.beginDevice({
      appId, brand, scopes, ...(openApiBaseUrl ? { openApiBaseUrl } : {}),
      signal: AbortSignal.timeout(8_000),
    });
    if (isHostedDeviceFlowUnsupported(result)) {
      return requestAuthorizationCode(appId, appSecret, brand, extraScopes, openId, isCurrent, openApiBaseUrl);
    }
    responseOK = result.ok;
    responseStatus = result.status;
    device = result.body;
  } else if (assertionConfig) {
    const result = await postOAuthWithClientAuth<HostedOAuthDevicePayload>({
      auth: {
        appId, brand, openApiBaseUrl,
        clientAssertion: assertionConfig,
        apiPath: '/oauth/v1/device_authorization',
      },
      body: { client_id: appId, scope: scopes.join(' ') },
      encoding: 'form',
      signal: AbortSignal.timeout(8_000),
    });
    responseOK = result.ok;
    responseStatus = result.status;
    device = result.body;
  } else {
    const response = await fetch(`${larkHosts(brand).accounts}/oauth/v1/device_authorization`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded',
        Authorization: `Basic ${Buffer.from(`${appId}:${appSecret}`).toString('base64')}`,
      },
      body: new URLSearchParams({ client_id: appId, scope: scopes.join(' ') }),
      signal: AbortSignal.timeout(8_000),
    });
    responseOK = response.ok;
    responseStatus = response.status;
    device = await response.json() as HostedOAuthDevicePayload;
  }
  if (isHostedDeviceFlowUnsupported({ status: responseStatus, body: device })) {
    return requestAuthorizationCode(appId, appSecret, brand, extraScopes, openId, isCurrent, openApiBaseUrl);
  }
  if (!responseOK || device.error) throw new Error('device_authorization_failed');
  if (!device.device_code || !device.verification_uri_complete
    || !Number.isFinite(device.expires_in) || device.expires_in! <= 0) {
    throw new Error('invalid_device_authorization_response');
  }
  if (!isCurrent()) throw new Error('authorization_origin_changed');
  const deviceCode = device.device_code;
  const expiresIn = Math.min(device.expires_in!, 300);
  const expiresAt = Date.now() + expiresIn * 1_000;
  let intervalMs = (Number.isFinite(device.interval) && device.interval! >= 1 ? device.interval! : 5) * 1_000;
  let nextPollAt = Date.now() + intervalMs;
  let inFlight: Promise<UserAuthorizationPollResult> | undefined;
  let terminal: UserAuthorizationPollResult | undefined;

  const pollOnce = async (): Promise<UserAuthorizationPollResult> => {
    nextPollAt = Date.now() + intervalMs;
    const signal = AbortSignal.timeout(Math.max(1, Math.min(8_000, expiresAt - Date.now())));
    try {
      let tokenResponseOK: boolean;
      let data: TokenResponse;
      if (hostedTransport) {
        const result = await hostedTransport.pollDevice({
          appId, brand, deviceCode, ...(openApiBaseUrl ? { openApiBaseUrl } : {}), signal,
        });
        if (isHostedDeviceFlowUnsupported(result)) {
          return { status: 'failed', error: 'device_flow_unsupported' };
        }
        tokenResponseOK = result.ok;
        data = result.body;
      } else if (assertionConfig) {
        const result = await postOAuthWithClientAuth<TokenResponse>({
          auth: { appId, brand, openApiBaseUrl, clientAssertion: assertionConfig },
          body: {
            grant_type: 'urn:ietf:params:oauth:grant-type:device_code',
            device_code: deviceCode,
            client_id: appId,
          },
          encoding: 'form',
          signal,
        });
        tokenResponseOK = result.ok;
        data = result.body;
      } else {
        const tokenResponse = await fetch(`${larkHosts(brand, openApiBaseUrl).openApi}/open-apis/authen/v2/oauth/token`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
          body: new URLSearchParams({
            grant_type: 'urn:ietf:params:oauth:grant-type:device_code',
            device_code: deviceCode,
            client_id: appId,
            client_secret: appSecret,
          }),
          signal,
        });
        tokenResponseOK = tokenResponse.ok;
        data = await tokenResponse.json() as TokenResponse;
      }
      if (!isCurrent()) return { status: 'failed', error: 'authorization_origin_changed' };
      if (Date.now() >= expiresAt) return { status: 'failed', error: 'expired_token' };
      if (data.error === 'authorization_pending') return { status: 'pending' };
      if (data.error === 'slow_down') {
        intervalMs += 5_000;
        nextPollAt = Date.now() + intervalMs;
        return { status: 'pending' };
      }
      if (data.error === 'access_denied') return { status: 'failed', error: 'access_denied' };
      if (data.error === 'expired_token' || data.error === 'invalid_grant') {
        return { status: 'failed', error: 'expired_token' };
      }
      if (!tokenResponseOK || data.error || !data.access_token
        || !Number.isFinite(data.expires_in) || data.expires_in <= 0) {
        return { status: 'failed', error: 'authorization_token_failed' };
      }
      const granted = new Set((data.scope ?? '').split(/\s+/));
      const missingScopes = scopes.filter(scope => !granted.has(scope));
      if (missingScopes.length > 0) {
        // 判定不变：缺任何一项照样拒绝、不落盘。只是把「缺了哪几项」和「是不是因为应用新
        // 版本还在企业审核」带回去，免得用户和 agent 对着一个错误码猜原因。版本查询是
        // 只读的 best-effort：查不到（无权限 / 网络 / 超时）只少一句说明，不改结论。
        const appVersionReview: AppVersionReviewLookup = hostedTransport
          ? { state: 'unknown', reason: 'hosted OAuth transport has no app-version review capability' }
          : await lookupAppVersionReview(appId, appSecret, brand, { signal, openApiBaseUrl, clientAssertion: assertionConfig });
        logger.info(
          `[user-token] authorization for ${appId} is missing scopes: ${missingScopes.join(' ')}`
          + ` (app version review: ${appVersionReview.state === 'in_review'
            ? `in review${appVersionReview.version ? ` ${appVersionReview.version}` : ''}`
            : appVersionReview.state === 'unknown' ? `unknown — ${appVersionReview.reason}` : 'not in review'})`,
        );
        return { status: 'failed', error: 'authorization_scope_missing', missingScopes, appVersionReview };
      }
      const authorized = await fetchAuthorizedUser(data.access_token, brand, signal, openApiBaseUrl);
      if (signal.aborted) return { status: 'failed', error: 'authorization_timeout' };
      if (!authorized.ok) return { status: 'failed', error: 'authorization_identity_unverified' };
      if (authorized.openId !== openId) return { status: 'failed', error: 'authorization_user_mismatch' };
      if (!isCurrent()) return { status: 'failed', error: 'authorization_origin_changed' };
      if (Date.now() >= expiresAt) return { status: 'failed', error: 'expired_token' };
      const now = Date.now();
      const replacement = replaceTokenForApp({
        access_token: data.access_token,
        refresh_token: data.refresh_token,
        token_type: data.token_type,
        expires_at: new Date(now + data.expires_in * 1_000).toISOString(),
        refresh_expires_at: data.refresh_token_expires_in > 0
          ? new Date(now + data.refresh_token_expires_in * 1_000).toISOString()
          : '',
        scope: data.scope,
        authorizationStartedAt,
        appId,
        brand,
        openId,
        ...(authorized.userName ? { userName: authorized.userName } : {}),
        ...onDemandMarker(scopes, data.scope),
      }, appId, brand, openId, undefined, 'authorization', authEpoch,
      () => isCurrent() && Date.now() < expiresAt);
      if (!replacement.saved) {
        return {
          status: 'failed',
          error: replacement.absent ? 'authorization_revoked' : 'authorization_scope_stale',
        };
      }
      return { status: 'ready', token: data.access_token };
    } catch {
      return { status: 'failed', error: signal.aborted ? 'authorization_timeout' : 'authorization_failed' };
    }
  };

  return {
    authUrl: device.verification_uri_complete,
    expiresIn,
    scopes,
    flow: 'device_code',
    poll: () => {
      if (!isCurrent()) return Promise.resolve({ status: 'failed', error: 'authorization_origin_changed' });
      if (terminal) return Promise.resolve(terminal);
      if (inFlight) return inFlight;
      if (Date.now() >= expiresAt) return Promise.resolve({ status: 'failed', error: 'expired_token' });
      if (Date.now() < nextPollAt) return Promise.resolve({ status: 'pending' });
      inFlight = pollOnce().then(result => {
        if (result.status !== 'pending') terminal = result;
        return result;
      }).finally(() => { inFlight = undefined; });
      return inFlight;
    },
  };
}

/**
 * 飞书文档订阅入口（/subscribe-lark-doc）专用的额外 OAuth scope。**不进**全局
 * DEFAULT_SCOPES —— 否则所有 bot 的通用 /login 都会请求这些 scope，
 * 没在开发者后台启用它们的 app 会一起 20043 失败。改由 /subscribe-lark-doc 在
 * 需要时通过 generateAuthUrl 的 extraScopes 单独带上。
 *
 * 每个 scope 都对着 src/setup/lark-scopes.json 校验过（错名会触发 authorize 报
 * 错 20043）。使用前仍需在开发者后台为该 app 启用这些 scope 并订阅评论事件。
 */
export const DOC_COMMENT_OAUTH_SCOPES = [
  'docs:document.subscription',  // 订阅文档事件（评论新增等）
  'docs:event:subscribe',        // 事件订阅
  'docs:document.comment:read',  // 读评论
  'docs:document.comment:create',// 回复 / 新建评论
  'wiki:wiki:readonly',          // 解析 wiki 节点 → obj_token
];

/**
 * 会话群标签（p2pMode=group + feedGroup）专用的额外 OAuth scope。飞书「消息分组」
 * 是用户个人侧边栏数据，只认 user_access_token —— 与 DOC_COMMENT_OAUTH_SCOPES
 * 同理**不进**通用 /login 的 DEFAULT_SCOPES。使用前需在开发者后台为该 app 启用
 * 这两个用户 scope（见 setup/lark-scopes.json）。
 */
export const FEED_GROUP_OAUTH_SCOPES = [
  'im:feed_group_v1:write',  // 创建/改名标签、把会话群挂进标签
  'im:feed_group_v1:read',   // 查询标签与成员（校验/去重）
];

/**
 * Resolve the OAuth redirect_uri. With global-config `oauthRedirectBase` set
 * (typically the host's dashboard origin), auth flows redirect to the
 * dashboard's `/oauth/callback` receiver and complete automatically; without
 * it, the legacy localhost paste-back address is used. The chosen URI must be
 * registered in the app's console redirect-URL whitelist either way.
 */
export function resolveOAuthRedirectUri(): string {
  return oauthRedirectUriFromBase(resolveOAuthRedirectBase().effective);
}

/**
 * Generate an OAuth authorization URL. Returns the URL and stores pending state.
 * Called by /login command handler.
 *
 * `openId` 是发起这次授权的人。传了它，回调拿到的 token 就归属到那个人名下
 * （`user-token-<appId>-<openId>.json`），第二个人 /login 不会覆盖第一个人。
 */
export function generateAuthUrl(
  appId: string,
  appSecret: string,
  brand: Brand = 'feishu',
  extraScopes: string[] = [],
  openId?: string,
  openApiBaseUrl?: string,
  clientAssertion?: LarkClientAssertionConfig,
  options: { redirectUri?: string; includeDefaultScopes?: boolean; excludeScopes?: readonly string[] } = {},
): { authUrl: string; state: string; expiresAt?: number } {
  const assertionConfig = effectiveClientAssertion(appId, clientAssertion);
  const hosted = hostedOAuthRequired(appId, appSecret, assertionConfig);
  if (hosted) requireHostedOAuthTransport(appId);
  const state = randomBytes(32).toString('hex');
  const redirectUri = options?.redirectUri ?? resolveOAuthRedirectUri();

  // By default, retain the ordinary login scopes and all existing user scopes.
  // A specialized flow may omit the default bundle or explicitly exclude a
  // high-sensitivity grant that must never be requested on this channel.
  const includeDefaultScopes = options.includeDefaultScopes !== false;
  const excludedScopes = new Set(options.excludeScopes ?? []);
  const verifiedOpenId = isUsableOpenId(openId) ? openId : undefined;
  // Build inherited scopes and the exclusion authority from one exact snapshot.
  const authorizationBaseline = verifiedOpenId
    ? loadTokenForApp(appId, brand, verifiedOpenId) : undefined;
  const scopes = (verifiedOpenId
    ? authorizationScopes(appId, brand, extraScopes, verifiedOpenId, includeDefaultScopes, authorizationBaseline)
    : [...new Set([...(includeDefaultScopes ? DEFAULT_SCOPES.split(' ') : []), ...extraScopes])])
    .filter(scope => !excludedScopes.has(scope));
  const scope = scopes.join(' ');
  const params = new URLSearchParams({
    client_id: appId,
    redirect_uri: redirectUri,
    response_type: 'code',
    state,
    scope,
  });

  // authorize 默认走 accounts host；显式配置了 clientAssertion.oauthBaseUrl 时优先对齐该 OAuth 基址。
  const authorizeBase = assertionConfig?.oauthBaseUrl ?? larkHosts(brand).accounts;
  const authUrl = `${authorizeBase}/open-apis/authen/v1/authorize?${params.toString()}`;

  // Store pending state for verification (expires in 5 minutes)
  pendingLogins.set(state, {
    state,
    redirectUri,
    appId,
    appSecret: hosted || assertionConfig ? '' : appSecret,
    ...(hosted ? { hosted: true as const } : {}),
    ...(assertionConfig ? { clientAssertion: assertionConfig } : {}),
    brand,
    ...(openApiBaseUrl !== undefined ? { openApiBaseUrl } : {}),
    ...(verifiedOpenId ? { openId: verifiedOpenId, authEpoch: readUserTokenEpoch(appId, verifiedOpenId) } : {}),
    scopes,
    ...(scopes.some(scope => ON_DEMAND_USER_SCOPES.includes(scope))
      ? { onDemandScopes: ON_DEMAND_USER_SCOPES.filter(scope => scopes.includes(scope)) }
      : {}),
    ...(excludedScopes.size ? { excludedScopes: [...excludedScopes] } : {}),
    ...(excludedScopes.size && verifiedOpenId ? {
      excludedScopeBaseline: {
        openId: verifiedOpenId,
        tokenVersion: tokenAuthorizationBaseline(authorizationBaseline?.token),
      },
    } : {}),
    createdAt: Date.now(),
  });
  savePendingLogin(pendingLogins.get(state)!);
  removeAuthorizationCodeFailure(state);

  // Clean up stale pending logins
  for (const [s, p] of pendingLogins) {
    if (Date.now() - p.createdAt > 5 * 60_000) pendingLogins.delete(s);
  }
  cleanupPendingLogins();
  cleanupAuthorizationClaims();
  cleanupAuthorizationCancellations();
  cleanupAuthorizationFailures();

  return { authUrl, state, expiresAt: pendingLogins.get(state)!.createdAt + 5 * 60_000 };
}

/** Watch the per-user token produced by one exact authorization_code state.
 * The token file is the cross-process success signal and oauth-failed/<state>.json
 * the terminal failure signal: Dashboard, loopback and chat paste-back converge
 * here without importing daemon memory. */
export function trackAuthorizationCodeRequest(input: {
  appId: string;
  appSecret: string;
  brand: Brand;
  openId: string;
  state: string;
  authUrl: string;
  /** Durable card recovery can outlive the five-minute pending file. */
  scopes?: string[];
  expiresAt?: number;
  isCurrent?: () => boolean;
  openApiBaseUrl?: string;
  clientAssertion?: LarkClientAssertionConfig;
}): UserAuthorizationRequest {
  const pending = readValidPendingLogin(input.state);
  const scopes = pending?.scopes ?? input.scopes ?? [];
  const expiresAt = pending
    ? pending.createdAt + 300_000
    : input.expiresAt ?? Date.now() + 300_000;
  const expiresIn = Math.max(1, Math.ceil((expiresAt - Date.now()) / 1_000));
  const isCurrent = input.isCurrent ?? (() => true);
  authorizationOriginChecks.set(input.state, isCurrent);
  let terminal: UserAuthorizationPollResult | undefined;
  let inFlight: Promise<UserAuthorizationPollResult> | undefined;

  const poll = (): Promise<UserAuthorizationPollResult> => {
    if (!isCurrent()) {
      cancelAuthorizationCodeState(input.state);
      authorizationOriginChecks.delete(input.state);
      return Promise.resolve({ status: 'failed', error: 'authorization_origin_changed' });
    }
    if (terminal) return Promise.resolve(terminal);
    if (inFlight) return inFlight;
    const loaded = loadTokenForApp(input.appId, input.brand, input.openId);
    if (!loaded || loaded.token.authorizationState !== input.state) {
      const failure = readAuthorizationCodeFailure(input.state);
      if (failure) {
        authorizationOriginChecks.delete(input.state);
        terminal = { status: 'failed', error: failure };
        return Promise.resolve(terminal);
      }
      if (Date.now() >= expiresAt) {
        authorizationOriginChecks.delete(input.state);
        return Promise.resolve({ status: 'failed', error: 'expired_token' });
      }
      return Promise.resolve({ status: 'pending' });
    }
    if (loaded.token.openId !== input.openId || !loaded.token.access_token) {
      return Promise.resolve({ status: 'failed', error: 'authorization_user_mismatch' });
    }
    inFlight = (async (): Promise<UserAuthorizationPollResult> => {
      if (!isCurrent()) {
        cancelAuthorizationCodeState(input.state);
        return { status: 'failed', error: 'authorization_origin_changed' };
      }
      // A matching token proves this exact state completed through the original
      // pending request. Recognize it even when a daemon restart delayed this
      // poll past the deadline; callback exchange itself still enforces that deadline.
      const granted = new Set(splitScopes(loaded.token.scope));
      const missingScopes = scopes.filter(scope => !granted.has(scope));
      if (missingScopes.length > 0) {
        const hosted = hostedOAuthRequired(input.appId, input.appSecret, input.clientAssertion);
        const appVersionReview: AppVersionReviewLookup = hosted
          ? { state: 'unknown', reason: 'hosted OAuth transport has no app-version review capability' }
          : await lookupAppVersionReview(input.appId, input.appSecret, input.brand, {
            ...(input.openApiBaseUrl ? { openApiBaseUrl: input.openApiBaseUrl } : {}),
            ...(input.clientAssertion ? { clientAssertion: input.clientAssertion } : {}),
            signal: AbortSignal.timeout(Math.max(1, Math.min(8_000, expiresAt - Date.now()))),
          }).catch((error: unknown): AppVersionReviewLookup => ({
            state: 'unknown', reason: error instanceof Error ? error.message : String(error),
          }));
        return { status: 'failed', error: 'authorization_scope_missing', missingScopes, appVersionReview };
      }
      return { status: 'ready', token: loaded.token.access_token };
    })().then(result => {
      authorizationOriginChecks.delete(input.state);
      terminal = result;
      return result;
    }).finally(() => { inFlight = undefined; });
    return inFlight;
  };

  return {
    authUrl: input.authUrl,
    expiresIn,
    scopes,
    flow: 'authorization_code',
    state: input.state,
    poll,
  };
}

export async function requestAuthorizationCode(
  appId: string,
  appSecret: string,
  brand: Brand,
  extraScopes: string[],
  openId: string,
  isCurrent: () => boolean = () => true,
  openApiBaseUrl?: string,
  clientAssertion?: LarkClientAssertionConfig,
): Promise<UserAuthorizationRequest> {
  if (!isUsableOpenId(openId) || !isCurrent()) throw new Error('authorization_origin_changed');
  const { authUrl, state } = generateAuthUrl(
    appId, appSecret, brand, extraScopes, openId, openApiBaseUrl, clientAssertion,
  );
  if (!isCurrent()) {
    pendingLogins.delete(state);
    removePendingLogin(state);
    throw new Error('authorization_origin_changed');
  }
  return trackAuthorizationCodeRequest({
    appId, appSecret, brand, openId, state, authUrl, isCurrent,
    ...(openApiBaseUrl ? { openApiBaseUrl } : {}),
    ...(clientAssertion ? { clientAssertion } : {}),
  });
}

/** Reissue a pending grant with a fresh one-time state pinned to loopback. */
export function reissueAuthorizationCodeWithLoopback(
  previousState: string,
  isCurrent: () => boolean = () => true,
): UserAuthorizationRequest {
  const previous = readValidPendingLogin(previousState);
  if (!previous || !previous.openId || !isCurrent()) throw new Error('authorization_request_expired');
  const { authUrl, state } = generateAuthUrl(
    previous.appId,
    previous.appSecret,
    previous.brand,
    previous.scopes ?? [],
    previous.openId,
    previous.openApiBaseUrl,
    previous.clientAssertion,
    { redirectUri: LOOPBACK_OAUTH_REDIRECT_URI },
  );
  pendingLogins.delete(previousState);
  authorizationOriginChecks.delete(previousState);
  removePendingLogin(previousState);
  return trackAuthorizationCodeRequest({
    appId: previous.appId,
    appSecret: previous.appSecret,
    brand: previous.brand,
    openId: previous.openId,
    state,
    authUrl,
    isCurrent,
    ...(previous.openApiBaseUrl ? { openApiBaseUrl: previous.openApiBaseUrl } : {}),
    ...(previous.clientAssertion ? { clientAssertion: previous.clientAssertion } : {}),
  });
}

/** 回调参数百分号编码无法解码（如孤立的 `%`、截断的转义）时的统一用户提示。 */
const INVALID_CALLBACK_ENCODING_MESSAGE = '❌ 授权失败：回调链接格式无效，请重新复制完整链接后重试';

/** Structured callback outcome for programmatic receivers (dashboard IPC).
 *  `matched=false` means the state belongs to another daemon process — the
 *  caller should try the next one rather than reporting failure. */
export interface CallbackHandleResult {
  matched: boolean;
  ok: boolean;
  message: string;
  /** 授权已保存、但飞书没给全申请的 scope 时的补充说明（见 describeCallbackMissingScopes）。 */
  warning?: string;
}

/**
 * Structured variant of handleCallbackUrl. Returns null when the URL is not a
 * callback at all; `{matched:false}` when the state is not pending or belongs
 * to another app, so the caller can try the next daemon.
 */
export async function tryHandleCallbackUrl(
  url: string,
  options?: { expectedAppId?: string },
): Promise<CallbackHandleResult | null> {
  const hasCode = /[?&]code=([^&]+)/.test(url);
  const stateMatch = /[?&]state=([^&]+)/.exec(url);
  if (!hasCode || !stateMatch) return null;
  let state: string;
  try {
    state = decodeURIComponent(stateMatch[1]);
  } catch {
    // 与 handleCallbackUrlDetailed 同一口径：畸形百分号编码不可能对应任何
    // pending state，返回结构化失败而不是让 URIError 冒泡成 IPC 500。
    return { matched: false, ok: false, message: INVALID_CALLBACK_ENCODING_MESSAGE };
  }
  // The persisted pending file is authoritative across processes. The auth
  // link may have been generated by another process / module instance, while a
  // local memory entry alone can be stale after a cross-process consumption.
  const pending = readValidPendingLogin(state);
  if (!pending) {
    return { matched: false, ok: false, message: 'state not pending for this app' };
  }
  // A same-host daemon can read every Bot's pending file. Reading is not
  // ownership: leave both memory and disk untouched so Dashboard can ask the
  // daemon whose bound app actually issued this state.
  if (options?.expectedAppId && pending.appId !== options.expectedAppId) {
    return { matched: false, ok: false, message: 'state belongs to another app' };
  }
  const detailed = await handleCallbackUrlDetailed(url, options);
  if (detailed === null) return null;
  return {
    matched: true,
    ok: detailed.message.startsWith('✅'),
    message: detailed.message,
    ...(detailed.warning ? { warning: detailed.warning } : {}),
  };
}

/**
 * Feed-group authorization status for the dashboard's session-group tag UI:
 * authorized = a stored token for this app carries the feed-group write scope
 * and is still usable (valid or refreshable).
 *
 * 飞书「消息分组」是某个人的收件箱侧边栏，bot 没有收件箱 —— 所以这里问的始终是
 * 「某个具体的人授权了没」。`openId` 给定时按人查，不给时沿用旧的 per-app 行为。
 */
export function getFeedGroupAuthStatus(
  appId: string,
  brand: Brand = 'feishu',
  ownerOpenId?: string,
): { authorized: boolean; expiresAt?: string } {
  try {
    // 与 resolveOwnerUserToken 同一条口径：优先 owner 自己的文件，回落到未标注归属
    // 的旧 per-app 文件，否则存量安装升级后徽标会莫名变成「未授权」。
    const loaded = loadTokenForApp(appId, brand, ownerOpenId, true);
    if (!loaded) return { authorized: false };
    const token = loaded.token;
    const scopes = (token.scope ?? '').split(/\s+/);
    if (!scopes.includes('im:feed_group_v1:write')) return { authorized: false };
    const refreshable = token.refresh_expires_at && new Date(token.refresh_expires_at) > new Date();
    const valid = token.expires_at && new Date(token.expires_at) > new Date();
    if (!valid && !refreshable) return { authorized: false };
    return { authorized: true, expiresAt: token.refresh_expires_at || token.expires_at };
  } catch {
    return { authorized: false };
  }
}

/**
 * 用刚拿到的 access_token 回读授权人是谁。
 *
 * OAuth token 响应本身不带 open_id，所以归属只能靠这一步确认。它同时是一道防线：
 * /login 链接可能被转给别人点，如果不核对，B 点了 A 的链接就会把 B 的 token 存到
 * A 名下 —— 之后 A 的每次操作都在用 B 的权限，且无声无息。
 */
type AuthorizedUser =
  | { ok: true; openId: string; userName?: string }
  /** Could not establish who authorized. `reason` is shown to the user, so it
   *  must say what failed rather than just "failed". */
  | { ok: false; reason: string };

// user_info 是授权码被消费之后的纯只读幂等回读：重试它不会再次兑换 code，也不会
// 改变「以实际授权人落盘」的判定。线上观察到 Bun 新建连接偶发 ECONNRESET（报错
// 形如 "The socket connection was closed unexpectedly"），立即重试即可拿到 200；
// 不重试会把已经换到的 access_token 白白丢弃。只对「结果未知」的传输/网关故障做
// 有界重试；确定性失败（401/403、业务 code 非 0、缺 open_id、Abort）立即 fail-closed。
const USER_INFO_MAX_ATTEMPTS = 3;
/** 第 1、2 次失败后的退避；最后一次失败后不再等待。 */
const USER_INFO_RETRY_DELAYS_MS = [300, 800] as const;
const USER_INFO_RETRYABLE_HTTP_STATUSES = new Set([429, 502, 503, 504]);
const USER_INFO_TRANSPORT_CODES = new Set([
  'ECONNABORTED', 'ECONNRESET', 'ECONNREFUSED', 'ETIMEDOUT', 'EAI_AGAIN',
  'ENETUNREACH', 'EHOSTUNREACH', 'ENOTFOUND', 'EPIPE', 'ERR_NETWORK',
]);
// undici/Bun 会把结构化 code 放在顶层或 cause 链上；部分层只在 message 里保留文本
// （Node: "fetch failed" + cause.code=UND_ERR_SOCKET；Bun: 顶层 code=ECONNRESET +
// "socket connection was closed unexpectedly"）。刻意不匹配裸 "timeout"/"aborted"：
// 前者可能是任意 API 错误，后者必须立即停止。
const USER_INFO_TRANSPORT_TEXT_RE = /\b(?:ECONNABORTED|ECONNRESET|ECONNREFUSED|ETIMEDOUT|EAI_AGAIN|ENETUNREACH|EHOSTUNREACH|ENOTFOUND|EPIPE|ERR_NETWORK|UND_ERR_[A-Z0-9_]+)\b|socket (?:hang up|disconnected|connection was closed)|connection (?:reset|refused|timed out|closed)|network error|timeout of \d+ms exceeded|fetch failed/i;

interface UserInfoErrorLayer {
  name?: unknown;
  code?: unknown;
  status?: unknown;
  response?: { status?: unknown } | null;
  message?: unknown;
  cause?: unknown;
}

/** Walk the bounded cause chain: fetch/SDK wrappers may hide the real code. */
function userInfoErrorLayers(error: unknown): UserInfoErrorLayer[] {
  const layers: UserInfoErrorLayer[] = [];
  let current: unknown = error;
  for (let depth = 0; current && depth < 6; depth++) {
    const layer = current as UserInfoErrorLayer;
    layers.push(layer);
    current = layer.cause;
  }
  return layers;
}

function userInfoLayerStatus(layer: UserInfoErrorLayer): number | undefined {
  const status = layer?.status ?? layer?.response?.status;
  return typeof status === 'number' && Number.isInteger(status) ? status : undefined;
}

export function isRetryableUserInfoHttpStatus(status: number): boolean {
  return USER_INFO_RETRYABLE_HTTP_STATUSES.has(status);
}

/**
 * 判定一次「抛异常」的 user_info 请求是否值得重试。HTTP 非 2xx 状态走 Response
 * 分支（见 fetchAuthorizedUser），这里额外兼容把状态挂在 error 上的形态。
 * 显式 HTTP 状态优先于传输文案：401/403/404 等是确定性裁决，不能被内层的
 * ECONNRESET 文本翻成可重试；429/502/503/504 则按政策重试。Abort 一律不重试。
 */
export function isTransientUserInfoError(error: unknown): boolean {
  const layers = userInfoErrorLayers(error);
  if (layers.some(layer => layer?.name === 'AbortError')) return false;

  const statuses = layers
    .map(userInfoLayerStatus)
    .filter((status): status is number => status !== undefined);
  if (statuses.length > 0) {
    const definitiveClientError = statuses.some(status =>
      status >= 400 && status < 500 && !USER_INFO_RETRYABLE_HTTP_STATUSES.has(status));
    if (definitiveClientError) return false;
    return statuses.some(status => USER_INFO_RETRYABLE_HTTP_STATUSES.has(status));
  }

  if (layers.some(layer => {
    const code = layer?.code;
    return typeof code === 'string'
      && (USER_INFO_TRANSPORT_CODES.has(code.toUpperCase())
        || /^UND_ERR_[A-Z0-9_]+$/.test(code.toUpperCase()));
  })) {
    return true;
  }
  if (layers.some(layer => layer?.name === 'TimeoutError' || layer?.name === 'LarkCallTimeoutError')) {
    return true;
  }
  return layers.some(layer => typeof layer?.message === 'string'
    && USER_INFO_TRANSPORT_TEXT_RE.test(layer.message));
}

function userInfoErrorMessage(error: unknown): string {
  if (error instanceof Error) return error.message;
  return String(error);
}

function abortFailureReason(signal?: AbortSignal): string {
  if (signal?.aborted) {
    const reason = signal.reason;
    return reason instanceof Error ? reason.message : '请求已中止';
  }
  return '请求已中止';
}

/** 可中断的退避等待；假时钟 harness 与真实定时器都能工作。 */
function userInfoSleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(signal.reason instanceof Error ? signal.reason : new Error('aborted'));
      return;
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal?.reason instanceof Error ? signal.reason : new Error('aborted'));
    };
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

export interface FetchUserInfoOptions {
  maxAttempts?: number;
  /** 每次重试前的等待；缺省 300ms、800ms（最后一次失败后不等待）。 */
  delaysMs?: readonly number[];
  /** 注入等待（测试用记录型 no-op 可避免真实等待）。 */
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
}

/** 回调链路无法从外部传参，用测试钩子注入短延迟；生产保持 null。 */
let userInfoRetryOptionsForTest: FetchUserInfoOptions | null = null;
export function __setUserInfoRetryOptionsForTest(options: FetchUserInfoOptions | null): void {
  userInfoRetryOptionsForTest = options;
}

export async function fetchAuthorizedUser(
  accessToken: string,
  brand: Brand,
  signal?: AbortSignal,
  openApiBaseUrl?: string,
  options?: FetchUserInfoOptions,
): Promise<AuthorizedUser> {
  const config: FetchUserInfoOptions = { ...userInfoRetryOptionsForTest, ...options };
  const maxAttempts = Math.max(1, config.maxAttempts ?? USER_INFO_MAX_ATTEMPTS);
  const delays = config.delaysMs ?? USER_INFO_RETRY_DELAYS_MS;
  const sleep = config.sleep ?? userInfoSleep;
  let lastReason = 'user_info 请求失败';

  for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
    if (signal?.aborted) {
      return { ok: false, reason: abortFailureReason(signal) };
    }

    let retryable = false;
    try {
      const res = await fetch(`${larkHosts(brand, openApiBaseUrl).openApi}/open-apis/authen/v1/user_info`, {
        headers: { Authorization: `Bearer ${accessToken}` },
        ...(signal ? { signal } : {}),
      });
      if (res.ok) {
        const body = await res.json() as { code?: number; msg?: string; data?: { open_id?: string; name?: string } };
        if (body.code !== 0 || !body.data) {
          return { ok: false, reason: `user_info code ${body.code ?? 'unknown'}${body.msg ? `: ${body.msg}` : ''}` };
        }
        if (!isUsableOpenId(body.data.open_id)) {
          return { ok: false, reason: 'user_info 未返回可用的 open_id' };
        }
        return {
          ok: true,
          openId: body.data.open_id,
          ...(body.data.name ? { userName: body.data.name } : {}),
        };
      }
      lastReason = `user_info HTTP ${res.status}`;
      retryable = isRetryableUserInfoHttpStatus(res.status);
    } catch (error) {
      // 中止（无论来自 signal 还是 fetch 自身）是调用方的明确决定，立即停止，
      // 不能把 AbortError 当成瞬态网络故障重试。
      if (signal?.aborted
        || userInfoErrorLayers(error).some(layer => layer?.name === 'AbortError')) {
        return { ok: false, reason: abortFailureReason(signal) || userInfoErrorMessage(error) };
      }
      lastReason = userInfoErrorMessage(error);
      retryable = isTransientUserInfoError(error);
    }

    if (!retryable || attempt === maxAttempts - 1) {
      return { ok: false, reason: lastReason };
    }

    logger.warn(
      `[user-token] user_info 瞬时失败，将重试 ${attempt + 1}/${maxAttempts - 1}：${lastReason}`,
    );
    const delayMs = delays[attempt] ?? delays[delays.length - 1] ?? 0;
    try {
      await sleep(delayMs, signal);
    } catch (error) {
      return { ok: false, reason: abortFailureReason(signal) || userInfoErrorMessage(error) };
    }
  }

  return { ok: false, reason: lastReason };
}

/**
 * Try to parse a callback URL and exchange the code for a token.
 * Returns a success message or null if the URL is not a valid callback.
 */
/**
 * Whether this process started the login a callback URL belongs to.
 *
 * The loopback callback listener (127.0.0.1:9768) answers for whatever BotMux
 * happens to own that port on the BROWSER's machine — often not the daemon that
 * issued the link (a bot deployed elsewhere, while the person also runs BotMux
 * locally). Such a callback is not ours to consume: the code is still good on
 * the issuing daemon, so the page must say where to send it instead of
 * reporting an expired link.
 */
export function callbackOrigin(url: string): 'own' | 'expired' | 'unknown' {
  const stateMatch = url.match(/[?&]state=([^&]+)/);
  if (!stateMatch) return 'unknown';
  let state: string;
  try { state = decodeURIComponent(stateMatch[1]); } catch { return 'unknown'; }
  const path = pendingPath(state);
  const hadPendingFile = !!path && existsSync(path);
  if (readValidPendingLogin(state)) return 'own';
  // Started here but past its lifetime: preserve the page's expired/unknown
  // distinction even though the invalid pending file has now been removed.
  return hadPendingFile ? 'expired' : 'unknown';
}

/**
 * /login 授权码回调的「缺权限」补充说明。
 *
 * 这条链路历来是「换到 token 就保存」：飞书没给全申请的 scope 时也照样存（保存前只防降权，
 * 见 replaceTokenForApp），这里不改那条判定，只是不能再让用户只看到一句「授权成功」——
 * 申请的权限还卡在应用新版本的企业审核里时，用户紧接着重试就会再撞缺权限，却不知道为什么。
 * 返回空串 = 没缺（或旧 pending 文件没记录申请了哪些 scope，无从对照）。
 */
async function describeCallbackMissingScopes(pending: PendingLogin, grantedScope: string | undefined): Promise<string | undefined> {
  // 只有响应没携带 scope 字段时才无从对照。显式空串是「一项都没授予」，
  // 必须继续枚举缺失项，不能和字段缺省一样静默跳过。
  if (grantedScope == null) return undefined;
  const granted = new Set(splitScopes(grantedScope));
  const missing = (pending.scopes ?? []).filter(scope => !granted.has(scope));
  if (missing.length === 0) return undefined;
  const review = pending.hosted
    ? { state: 'unknown' as const, reason: 'hosted OAuth transport has no app-version review capability' }
    : await lookupAppVersionReview(pending.appId, pending.appSecret, pending.brand, {
      openApiBaseUrl: pending.openApiBaseUrl,
      clientAssertion: effectiveClientAssertion(pending.appId, pending.clientAssertion),
    });
  logger.warn(
    `[user-token] OAuth login for ${pending.appId} saved without requested scopes: ${missing.join(' ')}`
    + ` (app version review: ${review.state}${review.state === 'in_review' && review.version ? ` ${review.version}` : ''})`,
  );
  const head = `⚠️ 但飞书没有授予本次申请的以下权限：${missing.join(' ')}。`;
  if (!reviewHoldsScopes(review, missing)) return `${head}用到这些权限的操作仍会失败。`;
  const outside = review.userScopes ? missing.filter(scope => !review.userScopes!.includes(scope)) : [];
  return `${head}应用新版本${review.version ? ` ${review.version}` : ''} 正在企业审核，`
    + '新申请的权限要等审核通过后才生效，请审核通过后再重新授权（审批进度可在飞书「审批」里查看）。'
    + (outside.length ? t('auth_scope_missing.not_in_review_version', { scopes: outside.join(' ') }, 'zh') : '');
}

/**
 * 回调处理的结构化结果：`message` 是成功/失败说明，`warning` 是「已保存但缺权限」的补充。
 * 自动回调页面（Dashboard `/oauth/callback`、回环 127.0.0.1:9768）成功时只显示固定文案，
 * 必须单独拿到 warning 才能把它显示出来。
 */
export async function handleCallbackUrlDetailed(
  url: string,
  options?: { expectedAppId?: string },
): Promise<{ message: string; warning?: string } | null> {
  // Match callback URL pattern
  const match = url.match(/[?&]code=([^&]+)/);
  const stateMatch = url.match(/[?&]state=([^&]+)/);
  if (!match || !stateMatch) return null;

  let code: string;
  let state: string;
  try {
    code = decodeURIComponent(match[1]);
    state = decodeURIComponent(stateMatch[1]);
  } catch {
    return { message: INVALID_CALLBACK_ENCODING_MESSAGE };
  }

  let pending = readValidPendingLogin(state);
  if (!pending) {
    return { message: '❌ 授权失败：state 不匹配或已过期，请重新发起授权' };
  }
  if (authorizationCodeStateBlocked(state)) {
    return { message: '❌ 授权已取消，本次没有保存。请由本人重新发起授权。' };
  }
  if (options?.expectedAppId && pending.appId !== options.expectedAppId) {
    return { message: '❌ 授权失败：该回调链接不属于当前机器人，请核对后重试' };
  }

  let consumed = false;
  const failed = (message: string, error: string) => {
    // A missing local transport is a retryable preflight failure: the code has
    // not been offered to any token endpoint, so both pending and waiter stay
    // alive. Once consumption starts, terminal outcomes must wake the issuer.
    if (consumed) recordAuthorizationCodeFailure(state, error);
    return { message };
  };

  // Exchange code for token
  try {
    const assertionConfig = effectiveClientAssertion(pending.appId, pending.clientAssertion);
    const hostedTransport = hostedOAuthRequired(pending.appId, pending.appSecret, assertionConfig)
      ? requireHostedOAuthTransport(pending.appId) : undefined;
    const claim = claimPendingLogin(state, options?.expectedAppId);
    if (claim.status === 'missing') {
      return { message: '❌ 授权失败：state 不匹配或已过期，请重新发起授权' };
    }
    if (claim.status === 'mismatch') {
      return { message: '❌ 授权失败：该回调链接不属于当前机器人，请核对后重试' };
    }
    pending = claim.pending;
    consumed = true;
    let responseOK: boolean;
    let responseStatus: number;
    let data: TokenResponse;
    if (hostedTransport) {
      const result = await hostedTransport.exchangeCode({
        appId: pending.appId, brand: pending.brand, code, redirectUri: pending.redirectUri,
        ...(pending.openApiBaseUrl ? { openApiBaseUrl: pending.openApiBaseUrl } : {}),
      });
      responseOK = result.ok;
      responseStatus = result.status;
      data = result.body;
    } else if (assertionConfig) {
      const result = await postOAuthWithClientAuth<TokenResponse>({
        auth: {
          appId: pending.appId,
          brand: pending.brand,
          openApiBaseUrl: pending.openApiBaseUrl,
          clientAssertion: assertionConfig,
        },
        body: {
          grant_type: 'authorization_code',
          code,
          client_id: pending.appId,
          redirect_uri: pending.redirectUri,
        },
        encoding: 'json',
      });
      responseOK = result.ok;
      responseStatus = result.status;
      data = result.body;
    } else {
      const res = await fetch(`${larkHosts(pending.brand, pending.openApiBaseUrl).openApi}/open-apis/authen/v2/oauth/token`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          grant_type: 'authorization_code',
          code,
          client_id: pending.appId,
          client_secret: pending.appSecret,
          redirect_uri: pending.redirectUri,
        }),
      });
      responseOK = res.ok;
      responseStatus = res.status;
      data = await res.json() as TokenResponse;
    }

    if (!responseOK) {
      return failed(`❌ 授权失败：Token 端点返回 HTTP ${responseStatus}`, 'authorization_token_failed');
    }
    if (data.error || !data.access_token) {
      return failed(`❌ 授权失败：${data.error_description || data.error || 'unknown error'}`, 'authorization_token_failed');
    }

    const now = new Date();
    // 归属以「实际完成授权的那个人」为准，回读 user_info 得到。发起人 open_id 只作
    // 校验对照：不一致说明链接被转给了别人点，此时按真实授权人落盘并明确告知，绝不
    // 把 B 的凭证存到 A 名下。
    const authorized = await fetchAuthorizedUser(data.access_token, pending.brand, undefined, pending.openApiBaseUrl);

    // 回读失败就不落盘。退回 pending.openId 是「猜」：一条 /login 链接完全可能被
    // 转给别人点，此时猜出来的归属正好把 B 的凭证记在 A 名下 —— 而这条链路存在的
    // 唯一理由就是防止这件事。宁可让人重来一次，也不能存一个可能张冠李戴的 token：
    // 存错了没有任何报错，只是之后 A 的每次操作都在用 B 的权限。
    if (!authorized.ok) {
      logger.warn(`[user-token] 放弃保存：无法确认授权人（${authorized.reason}）`);
      return failed(
        `❌ 授权未完成：拿到了 token，但无法确认是谁完成的授权（${authorized.reason}），`
          + '为避免记到错误的人名下，本次没有保存。请重新发起授权（重新走一次授权链接，'
          + '或在飞书发送 /login）。',
        'authorization_identity_unverified',
      );
    }

    const ownerOpenId = authorized.openId;
    const mismatched = isUsableOpenId(pending.openId) && pending.openId !== authorized.openId;
    const token: TokenStore = {
      access_token: data.access_token,
      refresh_token: data.refresh_token,
      token_type: data.token_type,
      expires_at: new Date(now.getTime() + data.expires_in * 1000).toISOString(),
      refresh_expires_at: data.refresh_token_expires_in > 0
        ? new Date(now.getTime() + data.refresh_token_expires_in * 1000).toISOString()
        : '',
      scope: data.scope,
      authorizationStartedAt: pending.createdAt,
      authorizationState: pending.state,
      appId: pending.appId,
      brand: pending.brand,
      openId: ownerOpenId,
      ...(authorized.userName ? { userName: authorized.userName } : {}),
      ...onDemandMarker(pending.onDemandScopes, data.scope),
    };

    // Normally generateAuthUrl already merged the requester's stored scopes.
    // Re-check against the actual clicker before overwrite as well: a forwarded
    // link (or a concurrent token update) can make those two identities/states
    // differ. Never replace a broader credential with a narrower one.
    //
    // Same person: the epoch frozen into the pending file when the link was
    // created. That file is what the dashboard process loads, so a /logout in
    // the daemon (which only bumps the on-disk epoch) is visible here without
    // a cross-process cancel flag. Any revoke after the link was issued makes
    // the locked re-read differ, including a revoke between agree and user_info.
    // A pending file from before this field existed has no authEpoch and is
    // treated as 0, so a person who has revoked since is refused and must
    // /login again.
    //
    // Someone else finished a forwarded link: their epoch is read now. A revoke
    // of theirs after this read and before the locked replace is refused. A
    // revoke of theirs that already happened before user_info returns still
    // saves — the clicker is unknowable until then (known residual: both a
    // fresh consent after their own /logout, and the slice between their agree
    // click and user_info).
    const samePerson = isUsableOpenId(pending.openId) && pending.openId === ownerOpenId;
    const authEpoch = isUsableOpenId(ownerOpenId)
      ? (samePerson ? (pending.authEpoch ?? 0) : readUserTokenEpoch(pending.appId, ownerOpenId))
      : undefined;
    afterCallbackOwnerEpochReadForTest?.(ownerOpenId, authEpoch ?? 0);
    const replacement = replaceTokenForApp(
      token, pending.appId, pending.brand, ownerOpenId, undefined, 'authorization', authEpoch,
      () => Date.now() - claim.pending.createdAt <= 5 * 60_000 && !authorizationCodeStateBlocked(state),
      undefined,
      samePerson && pending.excludedScopes && pending.excludedScopeBaseline
        ? { scopes: pending.excludedScopes, ...pending.excludedScopeBaseline }
        : undefined,
    );
    if (replacement.guardRefused) {
      return failed('❌ 授权已取消或已过期，本次没有保存。请由本人重新发起授权。', 'authorization_origin_changed');
    }
    if (!replacement.saved && replacement.absent) {
      return failed('❌ 授权已撤销，本次没有保存。请重新 /login。', 'authorization_revoked');
    }
    if (!replacement.saved) {
      logger.warn(`[user-token] 放弃保存：新 token 缺少旧 scope（${replacement.droppedScopes.join(', ')}）`);
      return failed(
        `❌ 授权未完成：新 token 缺少已有权限 ${replacement.droppedScopes.join(' ')}，`
          + '为避免覆盖后降权，本次没有保存。请由本人重新发起授权。',
        'authorization_scope_stale',
      );
    }
    logger.info(`[user-token] OAuth login successful, token saved for ${pending.appId} (per-user)`);

    const expiresAt = new Date(token.expires_at).toLocaleString('zh-CN', { timeZone: 'Asia/Shanghai' });
    const who = authorized.userName ? `${authorized.userName} ` : '';
    const saved = mismatched
      ? `✅ 授权成功，Token 已保存给实际完成授权的账号${who ? `（${authorized.userName}）` : ''}。\n`
        + `注意：这与发起 /login 的账号不是同一个人 —— 如果不是你本人操作，请让本人重新 /login。\n`
        + `有效期至 ${expiresAt}，过期后自动刷新。`
      : `✅ ${who}授权成功！Token 已保存。\n有效期至 ${expiresAt}，过期后自动刷新。`;
    const warning = await describeCallbackMissingScopes(pending, data.scope);
    return { message: saved, ...(warning ? { warning } : {}) };
  } catch (err: any) {
    return failed(`❌ 授权失败：${err.message}`, 'authorization_failed');
  }
}

/**
 * 把回调结果拼成一段文字（粘贴回调网址回话题、Dashboard 粘贴兜底等只显示一段文字的入口）。
 * 缺权限的补充说明接在成功说明后面，不能丢。
 */
export async function handleCallbackUrl(
  url: string,
  options?: { expectedAppId?: string },
): Promise<string | null> {
  const detailed = await handleCallbackUrlDetailed(url, options);
  if (detailed === null) return null;
  return detailed.warning ? `${detailed.message}\n${detailed.warning}` : detailed.message;
}

/**
 * Check if a message looks like an OAuth callback URL.
 */
export function isCallbackUrl(text: string): boolean {
  try {
    const parsed = new URL(text.trim());
    if ((parsed.protocol !== 'http:' && parsed.protocol !== 'https:') || !parsed.searchParams.get('code')) return false;
    if (['127.0.0.1', 'localhost', '[::1]'].includes(parsed.hostname)) return true;
    // Non-loopback paste-back is deliberately narrower: exact /oauth/callback,
    // both code and state, and an origin derived from trusted local config.
    return parsed.pathname === '/oauth/callback'
      && !!parsed.searchParams.get('state')
      && configuredOAuthCallbackOrigins().has(parsed.origin);
  } catch {
    return false;
  }
}

/**
 * Get current token status for /login status display.
 *
 * 传 `openId` → 报「你自己」授权了没（trigger-user 场景，别人的状态与你无关）。
 * 不传 → 报这个 bot 有没有任何可用的 per-app / 旧单文件 token（旧行为）。
 */
export function getTokenStatus(appId: string, brand: Brand = 'feishu', openId?: string): string {
  const loaded = loadTokenForApp(appId, brand, openId);
  if (!loaded) return '未登录（无 User Token）';

  const { token, source } = loaded;
  const accessValid = isValid(token.expires_at);
  const refreshValid = isValid(token.refresh_expires_at) || (!token.refresh_expires_at && !!token.refresh_token);
  const who = token.userName ? `${token.userName}，` : '';

  if (accessValid) {
    const expiresAt = new Date(token.expires_at).toLocaleString('zh-CN', { timeZone: 'Asia/Shanghai' });
    return `已登录（${who}来源: ${source}）\nToken 有效至 ${expiresAt}`;
  }
  if (refreshValid) {
    return `已登录但 Token 已过期，将在下次使用时自动刷新（${who}来源: ${source}）`;
  }
  return `Token 已过期且无法刷新，请重新 /login（${who}来源: ${source}）`;
}

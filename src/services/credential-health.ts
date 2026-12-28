import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, realpathSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { atomicWriteFileSync } from '../utils/atomic-write.js';
import { withFileLockSync } from '../utils/file-lock.js';
import type { TriggerUserAuthUserStatus, TriggerUserToolStatus } from './trigger-user-auth-status.js';

export type ModelCredentialState = 'unknown' | 'authorized' | 'auth-required';
export interface ModelCredentialHealth {
  state: ModelCredentialState;
  revision: number;
  checkedAt?: number;
  source?: 'native-login' | 'provider-failure';
  loginId?: string;
}
/** Why a local tool login needs the person. */
export type ToolNoticeReason = 'needs-login' | 'expiring';
/** When the person was last told of a cause, and how many times since it last
 *  resolved (0 = logged in again since). `retryAt`: that notice failed to send
 *  and may be sent once more from then on. */
export interface ToolNotice { at: number; count: number; retryAt?: number }
interface StoredHealth extends ModelCredentialHealth {
  notices?: Record<string, number>;
  toolNotices?: Partial<Record<ToolNoticeReason, ToolNotice>>;
  /** This person's login for this tool was seen working, and not withdrawn since. */
  toolLoggedIn?: true;
  completedLogins?: string[];
}

/** An unresolved tool login is repeated once after 4 hours, then once a day.
 *  A logout after a new login is told again, at most hourly if it flaps. */
const TOOL_NOTICE_RELOGIN_MS = 60 * 60_000;
const TOOL_NOTICE_REPEAT_MS = 4 * 60 * 60_000;
const TOOL_NOTICE_DAILY_MS = 24 * 60 * 60_000;
/** A notice that failed to send is retried 5, 10, 20 and 40 minutes later, then
 *  waits for its next regular turn. Each is sent on the person's next activity
 *  from then on. The retry phase is bounded by the provider's 1h uuid dedup
 *  window: `at` stays the first claim time throughout, so the uuid is stable
 *  and sparse activity cannot keep reopening the phase. Past the phase the
 *  regular 4h/24h ladder owns the cadence. */
const TOOL_NOTICE_RETRY_MS = 5 * 60_000;
const TOOL_NOTICE_RETRY_WINDOW_MS = 60 * 60_000;

export const modelCredentialHealthRoot = (dataDir: string): string => join(dataDir, '.dashboard-secret.model-credential-health');

export function credentialDomain(root: string, bin: string): string {
  const canonical = (path: string) => { try { return realpathSync(path); } catch { return resolve(path); } };
  return createHash('sha256').update(JSON.stringify([canonical(root), canonical(bin)])).digest('hex');
}

/** Only status metadata is stored. Credential files and their contents are never read. */
export class ModelCredentialHealthStore {
  constructor(private root: string, private now: () => number = Date.now) {}
  private path(domain: string): string {
    if (!/^[a-f0-9]{64}$/.test(domain)) throw new Error('invalid_credential_domain');
    return join(this.root, domain + '.json');
  }
  private readStored(domain: string): StoredHealth {
    try {
      const value = JSON.parse(readFileSync(this.path(domain), 'utf8')) as StoredHealth;
      if (!['unknown', 'authorized', 'auth-required'].includes(value.state) || !Number.isSafeInteger(value.revision)
        || value.revision < 0 || value.source !== undefined && !['native-login', 'provider-failure'].includes(value.source)
        || value.loginId !== undefined && (typeof value.loginId !== 'string' || value.loginId.length > 128) || value.checkedAt !== undefined && (!Number.isFinite(value.checkedAt) || value.checkedAt < 0)) throw new Error('invalid_health');
      return value;
    } catch { return { state: 'unknown', revision: 0 }; }
  }
  read(domain: string): ModelCredentialHealth {
    const value = this.readStored(domain);
    return { state: value.state !== 'unknown' && (value.checkedAt === undefined || this.now() - value.checkedAt > 15 * 60_000) ? 'unknown' : value.state, revision: value.revision, ...(value.checkedAt !== undefined ? { checkedAt: value.checkedAt } : {}),
      ...(value.source ? { source: value.source } : {}), ...(value.loginId ? { loginId: value.loginId } : {}) };
  }
  private update(domain: string, use: (value: StoredHealth) => StoredHealth): ModelCredentialHealth {
    mkdirSync(this.root, { recursive: true, mode: 0o700 });
    return withFileLockSync(this.path(domain), () => {
      const next = use(this.readStored(domain));
      atomicWriteFileSync(this.path(domain), JSON.stringify(next), { mode: 0o600 });
      return this.read(domain);
    });
  }
  failure(domain: string, revision: number): ModelCredentialHealth {
    return this.update(domain, value => value.revision !== revision ? value
      : { ...value, state: 'auth-required', checkedAt: this.now(), source: 'provider-failure' });
  }
  authenticated(domain: string, loginId: string): ModelCredentialHealth {
    if (!loginId) throw new Error('missing_login_id');
    return this.update(domain, value => value.loginId === loginId || value.completedLogins?.includes(loginId) ? value
      : { state: 'authorized', revision: value.revision + 1, checkedAt: this.now(), source: 'native-login', loginId,
        completedLogins: [...new Set([...(value.completedLogins ?? []), ...(value.loginId ? [value.loginId] : []), loginId])].slice(-64) });
  }
  private toolDomain(appId: string, openId: string, tool: string): string {
    return createHash('sha256').update(JSON.stringify(['tool-health', appId, openId, tool])).digest('hex');
  }
  /** Keyed by cause, never by expiry times: a short-lived token rolls over every
   *  couple of hours and would otherwise look like a new problem each time.
   *  A retry returns the notice it retries (same `at`), not a new one. */
  claimToolNotice(appId: string, openId: string, tool: string, reason: ToolNoticeReason): ToolNotice | undefined {
    let claimed: ToolNotice | undefined;
    this.update(this.toolDomain(appId, openId, tool), value => {
      const last = value.toolNotices?.[reason];
      const now = this.now();
      const wait = !last ? 0 : last.count === 0 ? TOOL_NOTICE_RELOGIN_MS
        : last.count === 1 ? TOOL_NOTICE_REPEAT_MS : TOOL_NOTICE_DAILY_MS;
      if (last && now >= last.at && now - last.at < wait) {
        // A bounded short retry only fires after its backoff and inside the 1h
        // phase. `at` is kept (same uuid) and never refreshed here: refreshing
        // it for a late return reopened the phase while leaving `count` unchanged,
        // so hourly activity with a permanently failing send retried forever and
        // deferred the 4h/24h ladder. Past the phase, wait for the regular claim.
        if (last.retryAt === undefined || now < last.retryAt
          || now - last.at >= TOOL_NOTICE_RETRY_WINDOW_MS) return value;
        claimed = { at: last.at, count: last.count };
      } else claimed = { at: now, count: (last?.count ?? 0) + 1 };
      return { ...value, toolNotices: { ...value.toolNotices, [reason]: claimed } };
    });
    return claimed;
  }
  /** The claimed notice failed to send. Only the claim still in the slot may
   *  open a retry: a newer claim or a login since then has superseded it. */
  toolNoticeFailed(appId: string, openId: string, tool: string, reason: ToolNoticeReason, claimed: ToolNotice): void {
    this.update(this.toolDomain(appId, openId, tool), value => {
      const last = value.toolNotices?.[reason];
      if (!last || last.at !== claimed.at || last.count !== claimed.count) return value;
      const now = this.now();
      const retryAt = now + Math.max(TOOL_NOTICE_RETRY_MS, now - last.at);
      if (retryAt - last.at >= TOOL_NOTICE_RETRY_WINDOW_MS) return value;
      return { ...value, toolNotices: { ...value.toolNotices, [reason]: { ...last, retryAt } } };
    });
  }
  /** Whether there is a login to restore. Someone who never logged in gets a
   *  login link when a tool actually needs one, not a notice ahead of time.
   *  Notices recorded before `toolLoggedIn` existed also prove an earlier login:
   *  `expiring` is only told of a working one, and count 0 means logged in again. */
  hadToolLogin(appId: string, openId: string, tool: string): boolean {
    const value = this.readStored(this.toolDomain(appId, openId, tool));
    return value.toolLoggedIn === true || value.toolNotices?.expiring !== undefined
      || value.toolNotices?.['needs-login']?.count === 0;
  }
  /** The person withdrew their logins on purpose: nothing to restore any more. */
  forgetToolLogins(appId: string, openId: string): void {
    for (const tool of ['bytedcli', 'lark-cli']) {
      if (!this.hadToolLogin(appId, openId, tool)) continue;
      this.update(this.toolDomain(appId, openId, tool), ({ toolLoggedIn: _, toolNotices: __, ...rest }) => rest);
    }
  }
  /** The person is logged in, so a later logout is news, not a repeat.
   *  `expiring` stays: automatic renewal alone makes it come and go. */
  resolveToolLogin(appId: string, openId: string, tool: string): void {
    const domain = this.toolDomain(appId, openId, tool);
    const stored = this.readStored(domain);
    if (stored.toolLoggedIn && !stored.toolNotices?.['needs-login']?.count) return;
    this.update(domain, value => {
      const last = value.toolNotices?.['needs-login'];
      return { ...value, toolLoggedIn: true, ...(last ? { toolNotices: { ...value.toolNotices, 'needs-login': { at: last.at, count: 0 } } } : {}) };
    });
  }
  claimNotice(domain: string, appId: string, openId: string): boolean {
    const key = createHash('sha256').update(JSON.stringify([appId, openId])).digest('hex');
    let claimed = false;
    this.update(domain, value => {
      if (value.state !== 'auth-required' || value.notices?.[key] !== undefined && this.now() - value.notices[key] < 5 * 60_000) return value;
      claimed = true;
      const notices = Object.fromEntries(Object.entries(value.notices ?? {}).filter(([, at]) => Number.isFinite(at) && this.now() - at < 5 * 60_000));
      return { ...value, notices: { ...notices, [key]: this.now() } };
    });
    return claimed;
  }
}

export interface ToolCredentialHealth extends TriggerUserToolStatus { expiringSoon: boolean }
export function projectToolCredentialHealth(value: TriggerUserAuthUserStatus, now = Date.now()) {
  const project = (tool: TriggerUserToolStatus): ToolCredentialHealth => {
    const deadline = Date.parse(tool.refreshExpiresAt ?? tool.expiresAt ?? '');
    const expiry = (value: string | undefined) => value && Number.isFinite(Date.parse(value)) ? new Date(value).toISOString() : undefined;
    const expiresAt = expiry(tool.expiresAt); const refreshExpiresAt = expiry(tool.refreshExpiresAt);
    return { state: tool.state, basis: tool.basis, ...(expiresAt ? { expiresAt } : {}), ...(refreshExpiresAt ? { refreshExpiresAt } : {}),
      expiringSoon: tool.state === 'authorized' && Number.isFinite(deadline) && deadline <= now + 10 * 60_000 };
  };
  return { coverage: value.coverage, tools: { bytedcli: project(value.tools.bytedcli), 'lark-cli': project(value.tools['lark-cli']), 'user-token': project(value.tools['user-token']) } };
}

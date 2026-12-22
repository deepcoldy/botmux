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
 *  resolved (0 = logged in again since). */
interface ToolNotice { at: number; count: number }
interface StoredHealth extends ModelCredentialHealth {
  notices?: Record<string, number>;
  toolNotices?: Partial<Record<ToolNoticeReason, ToolNotice>>;
  completedLogins?: string[];
}

/** An unresolved tool login is repeated once after 4 hours, then once a day.
 *  A logout after a new login is told again, at most hourly if it flaps. */
const TOOL_NOTICE_RELOGIN_MS = 60 * 60_000;
const TOOL_NOTICE_REPEAT_MS = 4 * 60 * 60_000;
const TOOL_NOTICE_DAILY_MS = 24 * 60 * 60_000;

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
   *  couple of hours and would otherwise look like a new problem each time. */
  claimToolNotice(appId: string, openId: string, tool: string, reason: ToolNoticeReason): boolean {
    let claimed = false;
    this.update(this.toolDomain(appId, openId, tool), value => {
      const last = value.toolNotices?.[reason];
      const now = this.now();
      const wait = !last ? 0 : last.count === 0 ? TOOL_NOTICE_RELOGIN_MS
        : last.count === 1 ? TOOL_NOTICE_REPEAT_MS : TOOL_NOTICE_DAILY_MS;
      if (last && now >= last.at && now - last.at < wait) return value;
      claimed = true;
      return { ...value, toolNotices: { ...value.toolNotices, [reason]: { at: now, count: (last?.count ?? 0) + 1 } } };
    });
    return claimed;
  }
  /** The person logged in again, so a later logout is news, not a repeat.
   *  `expiring` stays: automatic renewal alone makes it come and go. */
  resolveToolLogin(appId: string, openId: string, tool: string): void {
    const domain = this.toolDomain(appId, openId, tool);
    if (!this.readStored(domain).toolNotices?.['needs-login']?.count) return;
    this.update(domain, value => {
      const last = value.toolNotices?.['needs-login'];
      return last ? { ...value, toolNotices: { ...value.toolNotices, 'needs-login': { ...last, count: 0 } } } : value;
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

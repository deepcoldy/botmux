/**
 * Durable, secret-free bindings for the small set of local OAuth cards whose
 * restart action remains meaningful after a daemon restart. Session/turn-bound
 * authorization cards deliberately do not register here: an expired turn must
 * not become recoverable merely because its card is still visible.
 */
import { mkdirSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { randomBytes } from 'node:crypto';
import { config } from '../config.js';
import type { Locale } from '../i18n/index.js';
import { atomicWriteFileSync } from '../utils/atomic-write.js';
import { withFileLock } from '../utils/file-lock.js';
import { isUsableOpenId } from '../utils/open-id.js';
import type { UserAuthorizationRequest } from '../utils/user-token.js';
import type { AuthLinkDelivery } from './auth-link-delivery.js';

const ID_RE = /^[a-f0-9]{64}$/;
const APP_ID_RE = /^[A-Za-z0-9_-]{1,120}$/;
const KIND_RE = /^[a-z0-9][a-z0-9-]{0,63}$/;
const MAX_BINDING_BYTES = 64 * 1024;

export type RecoverableAuthCardDelivery = Extract<AuthLinkDelivery, 'inline' | 'dm' | 'ephemeral'>;

export interface UserAuthorizationCardRecoveryDescriptor {
  /** Registered locally by the owning feature; never accepted as a module path. */
  kind: string;
  /** JSON-only, feature-specific continuation. Never includes credentials. */
  payload: Record<string, unknown>;
}

export interface UserAuthorizationCardRecoveryBinding {
  version: 1;
  cardId: string;
  state: string;
  status: 'active' | 'success';
  /** OAuth success and feature completion are separate durable phases. */
  continuationStatus?: 'pending' | 'done';
  appId: string;
  botName: string;
  openId: string;
  locale?: Locale;
  notice?: string;
  /** Optional user-facing next action after success; never a credential or callback URL. */
  successDetail?: string;
  messageId: string;
  chatId?: string;
  delivery: RecoverableAuthCardDelivery;
  /** Existing authorization_code grant needed to resume polling after restart. */
  authUrl: string;
  scopes: string[];
  expiresAt: number;
  recovery: UserAuthorizationCardRecoveryDescriptor;
  updatedAt: number;
}

export interface UserAuthorizationCardRecoveryHandler {
  /** Re-read live bot/owner/policy state before issuing a replacement grant. */
  restart: (binding: UserAuthorizationCardRecoveryBinding) => Promise<UserAuthorizationRequest>;
  /** Reattach the existing state without minting a replacement. */
  resume?: (binding: UserAuthorizationCardRecoveryBinding) => UserAuthorizationRequest;
  /** Reused by loopback reissue and every later restart generation. */
  isCurrent?: (binding: UserAuthorizationCardRecoveryBinding) => boolean;
  /** True only when every continuation is complete; false retries, auth_required stops this run. */
  completed?: (binding: UserAuthorizationCardRecoveryBinding) => Promise<boolean | 'auth_required'>;
}

const handlers = new Map<string, UserAuthorizationCardRecoveryHandler>();

export function registerUserAuthorizationCardRecoveryHandler(
  kind: string,
  handler: UserAuthorizationCardRecoveryHandler,
): void {
  if (!KIND_RE.test(kind)) throw new Error('invalid authorization recovery kind');
  handlers.set(kind, handler);
}

export function userAuthorizationCardRecoveryHandler(kind: string): UserAuthorizationCardRecoveryHandler | undefined {
  return handlers.get(kind);
}

export function newUserAuthorizationCardRecoveryId(): string {
  return randomBytes(32).toString('hex');
}

function recoveryDirectory(): string {
  return join(config.session.dataDir, 'oauth-card-recovery');
}

function recoveryPath(cardId: string): string {
  if (!ID_RE.test(cardId)) throw new Error('invalid authorization recovery card id');
  return join(recoveryDirectory(), `${cardId}.json`);
}

function validText(value: unknown, max: number): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= max;
}

/** Parse only the durable binding schema. Action values are never merged into it. */
export function readUserAuthorizationCardRecovery(cardId: string): UserAuthorizationCardRecoveryBinding | null {
  let path: string;
  try { path = recoveryPath(cardId); } catch { return null; }
  try {
    if (statSync(path).size > MAX_BINDING_BYTES) return null;
    const value = JSON.parse(readFileSync(path, 'utf8')) as Record<string, unknown>;
    const recovery = value.recovery as Record<string, unknown> | undefined;
    const payload = recovery?.payload;
    if (value.version !== 1 || value.cardId !== cardId || !ID_RE.test(cardId)) return null;
    if (typeof value.state !== 'string' || !ID_RE.test(value.state)) return null;
    if (value.status !== 'active' && value.status !== 'success') return null;
    if (value.continuationStatus !== undefined && value.continuationStatus !== 'pending' && value.continuationStatus !== 'done') return null;
    if (typeof value.appId !== 'string' || !APP_ID_RE.test(value.appId)) return null;
    if (!validText(value.botName, 512) || !isUsableOpenId(value.openId as string | undefined)) return null;
    if (value.locale !== undefined && value.locale !== 'zh' && value.locale !== 'en') return null;
    if (value.notice !== undefined && (typeof value.notice !== 'string' || value.notice.length > 4096)) return null;
    if (value.successDetail !== undefined && !validText(value.successDetail, 4096)) return null;
    if (!validText(value.messageId, 512)) return null;
    if (value.chatId !== undefined && !validText(value.chatId, 512)) return null;
    if (value.delivery !== 'inline' && value.delivery !== 'dm' && value.delivery !== 'ephemeral') return null;
    if (!validText(value.authUrl, 8192)) return null;
    if (!Array.isArray(value.scopes) || value.scopes.length > 64
      || value.scopes.some(scope => typeof scope !== 'string' || scope.length === 0 || scope.length > 256)) return null;
    if (!Number.isSafeInteger(value.expiresAt) || (value.expiresAt as number) < 0) return null;
    if (!recovery || typeof recovery.kind !== 'string' || !KIND_RE.test(recovery.kind)) return null;
    if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return null;
    if (!Number.isSafeInteger(value.updatedAt) || (value.updatedAt as number) < 0) return null;
    return value as unknown as UserAuthorizationCardRecoveryBinding;
  } catch {
    return null;
  }
}

export function listUserAuthorizationCardRecovery(): UserAuthorizationCardRecoveryBinding[] {
  let names: string[];
  try { names = readdirSync(recoveryDirectory()); } catch { return []; }
  const bindings: UserAuthorizationCardRecoveryBinding[] = [];
  for (const name of names) {
    if (!/^[a-f0-9]{64}\.json$/.test(name)) continue;
    const binding = readUserAuthorizationCardRecovery(name.slice(0, -5));
    if (binding) bindings.push(binding);
  }
  return bindings;
}

export function writeUserAuthorizationCardRecovery(binding: UserAuthorizationCardRecoveryBinding): void {
  const path = recoveryPath(binding.cardId);
  mkdirSync(recoveryDirectory(), { recursive: true, mode: 0o700 });
  atomicWriteFileSync(path, JSON.stringify({ ...binding, updatedAt: Date.now() }), {
    mode: 0o600,
    durable: true,
    followTargetSymlink: false,
  });
}

/** Serialize state rotation across daemon processes; the callback re-reads after acquiring it. */
export function withUserAuthorizationCardRecoveryLock<T>(
  cardId: string,
  fn: () => Promise<T>,
): Promise<T> {
  const path = recoveryPath(cardId);
  mkdirSync(recoveryDirectory(), { recursive: true, mode: 0o700 });
  return withFileLock(path, fn);
}

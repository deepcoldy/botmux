import { createHash, createPublicKey, verify, type KeyObject } from 'node:crypto';
import type { IncomingHttpHeaders } from 'node:http';

export const userWebhookPrefix = '/__botmux/webhook-user/v1';
export const webhookAssertionHeader = 'x-botmux-daemon-webhook-identity';
export const webhookCredentialProofHeader = 'x-botmux-daemon-webhook-tool-proof';
export const webhookChatScopeHeader = 'x-botmux-daemon-webhook-chat-scope';

export interface VerifiedWebhookUser {
  email: string;
  credentialProof?: string;
  /** Empty means the connector permits any chat; absent is a legacy caller. */
  chatScope?: string[];
}

export function isWebhookChatScope(value: unknown): value is string[] {
  return Array.isArray(value) && value.every(chat => typeof chat === 'string' && chat.length > 0);
}

const protectedHeader = Buffer.from('{"alg":"EdDSA","typ":"botmux-webhook+jwt"}').toString('base64url');
const routingHeaders = [
  'authorization', 'x-botmux-token', 'x-botmux-chat-id', 'x-botmux-session-id', 'x-botmux-root-message-id',
  'x-botmux-dry-run', 'x-botmux-wait', 'x-botmux-async', 'x-botmux-timeout-ms',
  'x-botmux-idempotency-key', 'idempotency-key', 'x-idempotency-key',
];

const bindings = new Map<object, { machine: string; key: KeyObject }>();

/** The authenticated registration reply is the sole source of verification keys. */
export function registerWebhookUserKey(connection: object, machine: string, key: unknown): void {
  bindings.delete(connection);
  if (typeof key !== 'string' || !/^[A-Za-z0-9_-]{43}$/.test(key)) return;
  try {
    const publicKey = createPublicKey({ key: { kty: 'OKP', crv: 'Ed25519', x: key }, format: 'jwk' });
    bindings.set(connection, { machine, key: publicKey });
  } catch { /* malformed registration leaves this connection untrusted */ }
}

export function clearWebhookUserKey(connection: object): void {
  bindings.delete(connection);
}

function digest(method: string, target: string, headers: IncomingHttpHeaders, body: Buffer): string {
  const hash = createHash('sha256');
  const field = (value: string) => hash.update(value).update('\0');
  field(method);
  field(target);
  for (const name of routingHeaders) {
    const value = headers[name];
    field(Array.isArray(value) ? value.join(', ') : value ?? '');
  }
  return hash.update(body).digest('base64url');
}

export function verifyWebhookUserProof(
  assertion: string | string[] | undefined, target: string, headers: IncomingHttpHeaders, body: Buffer,
): { email: string; nonce: string; expiresAt: number; credential: boolean } | undefined {
  if (typeof assertion !== 'string' || assertion.length > 4096) return;
  const parts = assertion.split('.');
  if (parts.length !== 3 || parts[0] !== protectedHeader) return;
  try {
    // The unsigned audience only selects a candidate key; signature verification
    // below is still mandatory before any claim is trusted.
    const claims = JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8'));
    const candidates = typeof claims.aud === 'string'
      ? [...bindings.values()].filter(binding => binding.machine === claims.aud)
      : [];
    if (candidates.length === 0) return;
    const now = Math.floor(Date.now() / 1000);
    // Allow five seconds of clock skew at issuance. Expiry is a hard cutoff.
    if (!Number.isSafeInteger(claims.exp) || claims.exp <= now || claims.exp > now + 35 ||
      typeof claims.sub !== 'string' || !/^[^\s@]{1,128}@[^\s@]{1,128}$/.test(claims.sub) ||
      typeof claims.jti !== 'string' || !/^[A-Za-z0-9_-]{22}$/.test(claims.jti) ||
      claims.request !== digest('POST', target, headers, body)) return;
    // machineId is only platform-scoped. Try every currently registered key for
    // this audience; signature proof, not map insertion order, selects the platform.
    for (const binding of candidates) {
      if (!verify(null, Buffer.from(parts[0] + '.' + parts[1]), binding.key, Buffer.from(parts[2], 'base64url'))) continue;
      return { email: claims.sub, nonce: claims.jti, expiresAt: claims.exp, credential: claims.credential === true };
    }
    return;
  } catch { return; }
}

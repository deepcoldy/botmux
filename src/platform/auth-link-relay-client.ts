/**
 * Machine-auth client for the platform's authorization-message relay.
 *
 * When this bot's direct message to a person is refused because the person is
 * outside the bot's availability (Feishu 230013), the daemon hands the same
 * authorization message to the platform (`POST /v1/machine/auth-link-relay`),
 * whose own bot DMs it to the person by union_id.
 *
 * Shape mirrors `credential-request-client.ts`: binding + http are injectable
 * and it never throws.
 */
import { postJson } from './platform-http.js';
import { readPlatformBinding } from './binding.js';
import { withHardTimeout } from './credential-grant-client.js';

export const AUTH_LINK_RELAY_PATH = '/v1/machine/auth-link-relay';
/** One attempt only: a retry after a timeout can deliver the message twice. */
const RELAY_TIMEOUT_MS = 10_000;

/** `sent`: the platform bot delivered it. `undeliverable`: Feishu refused the
 *  platform bot too. `unavailable`: no binding, no endpoint, or no answer. */
export type AuthLinkRelayResult = 'sent' | 'undeliverable' | 'unavailable';

export interface AuthLinkRelayOptions {
  binding?: { platformUrl: string; machineToken: string; machineId: string } | null;
  timeoutMs?: number;
  http?: { post: typeof postJson };
  isCurrent?: () => boolean;
}

export async function relayAuthLinkViaPlatform(
  req: { unionId: string; appId: string; text: string },
  opts: AuthLinkRelayOptions = {},
): Promise<AuthLinkRelayResult> {
  try {
    const b = opts.binding !== undefined ? opts.binding : readPlatformBinding();
    if (!b) return 'unavailable';
    const url = `${b.platformUrl.replace(/\/+$/, '')}${AUTH_LINK_RELAY_PATH}`;
    const timeoutMs = opts.timeoutMs ?? RELAY_TIMEOUT_MS;
    const post = (opts.http ?? { post: postJson }).post;
    const { status, json } = await withHardTimeout(signal => {
      if (opts.isCurrent?.() === false) throw new Error('authorization context changed before write');
      return post(url,
        { unionId: req.unionId, appId: req.appId, text: req.text, machineId: b.machineId },
        { headers: { authorization: `Bearer ${b.machineToken}` }, timeoutMs, freshConnection: true, signal });
    }, timeoutMs);
    const rec = (json && typeof json === 'object' ? json : {}) as Record<string, unknown>;
    if (status < 200 || status >= 300 || rec.ok !== true) return 'unavailable';
    return rec.status === 'sent' ? 'sent' : rec.status === 'undeliverable' ? 'undeliverable' : 'unavailable';
  } catch {
    return 'unavailable';
  }
}

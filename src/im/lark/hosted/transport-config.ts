/**
 * Single source of truth for parsing/validating `larkTransport` config.
 *
 * The daemon parser (`bot-registry.ts`), the write-path validator
 * (`setup/bots-config-validation.ts`) and the fleet preflight
 * (`setup/local-bot.ts`) MUST reach the same verdict for one row: a
 * deterministic malformed transport is a config error everywhere, never a
 * transient network failure. This module is intentionally free of the Lark
 * SDK and logger so the pure validator can import it without pulling the
 * runtime client graph.
 */
import { normalizeOpenApiBaseUrl } from '../open-api-base-url.js';
import { assertHostedCredentialRef } from './hosted-credential.js';

export type LarkTransportConfig =
  | { mode: 'direct' }
  | {
      mode: 'hosted';
      /** Selected hosted platform origin. Never inferred from a primary binding. */
      platformUrl: string;
      /** Optional 0600 JSON file containing hbt and runtime identity/fences. */
      credentialRef?: string;
      /** May instead be supplied by the credential/runtime provider. */
      hostedBotId?: string;
    };

export function hostedLoopbackHttpAllowed(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.NODE_ENV === 'test' && env.BOTMUX_HOSTED_ALLOW_LOOPBACK_HTTP === '1';
}

/** Reuse the strict OpenAPI origin grammar, with a second explicit HTTP gate. */
export function normalizeHostedPlatformUrl(
  raw: unknown,
  options: { allowLoopbackHttp?: boolean } = {},
): string {
  const origin = normalizeOpenApiBaseUrl(raw);
  if (new URL(origin).protocol === 'http:' && options.allowLoopbackHttp !== true) {
    throw new Error('Hosted platformUrl allows loopback HTTP only in explicit test environments');
  }
  return origin;
}

export function parseLarkTransportConfig(
  raw: unknown,
  context: string,
  options: { allowLoopbackHttp?: boolean } = {},
): LarkTransportConfig | undefined {
  if (raw === undefined) return undefined;
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error(`${context} must be an object`);
  }
  const input = raw as Record<string, unknown>;
  if (input.mode !== 'direct' && input.mode !== 'hosted') {
    throw new Error(`${context}.mode must be "direct" or "hosted"`);
  }
  const allowedKeys = input.mode === 'hosted'
    ? new Set(['mode', 'platformUrl', 'credentialRef', 'hostedBotId'])
    : new Set(['mode']);
  for (const key of Object.keys(input)) {
    if (!allowedKeys.has(key)) throw new Error(`${context} contains unsupported field: ${key}`);
  }
  if (input.mode === 'direct') return { mode: 'direct' };
  const platformUrl = normalizeHostedPlatformUrl(input.platformUrl, {
    allowLoopbackHttp: options.allowLoopbackHttp ?? hostedLoopbackHttpAllowed(),
  });
  const credentialRef = input.credentialRef === undefined
    ? undefined
    : assertHostedCredentialRef(input.credentialRef);
  if (input.hostedBotId !== undefined && (
    typeof input.hostedBotId !== 'string'
    || !input.hostedBotId
    || /[\s\p{Cc}]/u.test(input.hostedBotId)
  )) {
    throw new Error(`${context}.hostedBotId must be a non-empty id without whitespace`);
  }
  return {
    mode: 'hosted',
    platformUrl,
    credentialRef,
    hostedBotId: input.hostedBotId as string | undefined,
  };
}

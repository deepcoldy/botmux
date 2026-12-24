/** Construct SDK clients through one credential-aware factory boundary. */
import type { Client as LarkClient, Logger } from '@larksuiteoapi/node-sdk';
import { createLarkUploadHttpPool } from '../../../utils/lark-http-pool.js';
import { larkCredentialParams, type LarkClientAssertionConfig } from '../client-assertion.js';
import { larkSdk } from '../lark-sdk.js';
import {
  createHostedAxiosAdapter,
  createHostedHttpInstance,
  HOSTED_SYNTHETIC_ASSERTION,
  HOSTED_SYNTHETIC_OAUTH_BASE,
  type AdapterRequestRecord,
  type TokenTermination,
} from './hosted-axios-adapter.js';
import {
  createHostedFileCredentialProvider,
  type HostedCredentialProvider,
  type HostedGenerationProvider,
} from './hosted-credential.js';
import { normalizeHostedPlatformUrl } from './transport-config.js';
import { readPlatformBindingByUrl } from '../../../platform/binding.js';
import { createPlatformOriginFailover } from '../../../platform/origin-failover.js';

export { HOSTED_SYNTHETIC_ASSERTION, HOSTED_SYNTHETIC_OAUTH_BASE } from './hosted-axios-adapter.js';
// Canonical transport parser/validator lives in transport-config.ts so the
// write validator and fleet preflight share it; re-export for existing callers.
export { hostedLoopbackHttpAllowed, normalizeHostedPlatformUrl } from './transport-config.js';

export type HostedClientPurpose = 'normal' | 'upload' | 'probe';

export interface CreateHostedLarkClientOptions {
  appId: string;
  platformUrl: string;
  /** Absolute path to an exactly-0600 JSON credential file. */
  credentialRef?: string;
  hostedBotId?: string;
  /** Explicit provider takes precedence over credentialRef (memory enrollment). */
  credentialProvider?: HostedCredentialProvider;
  /** Explicit runtime fence takes precedence over file generation/incarnation. */
  generationProvider?: HostedGenerationProvider;
  purpose: HostedClientPurpose;
  /** Effective OpenAPI origin; the proxy still owns the actual upstream choice. */
  domain?: string;
  logger?: Logger;
  timeoutMs?: number;
  allowLoopbackHttp?: boolean;
  onRecord?: (record: AdapterRequestRecord) => void;
  tokenTerminations?: TokenTermination[];
}

/** Optional detached-client injection; direct callers do not construct this. */
export type HostedLarkTransport = Partial<Pick<
  CreateHostedLarkClientOptions,
  'credentialRef' | 'hostedBotId' | 'credentialProvider' | 'generationProvider' | 'allowLoopbackHttp'
>>;

function missingCredentialProvider(): never {
  throw new Error('Hosted credentialRef or in-memory credentialProvider is required');
}

/**
 * The SDK 1.73 constructor requires appSecret or clientAssertionProvider. This
 * provider is a local, deterministic placeholder only: it performs no I/O and
 * its value is accepted solely by the adapter's exact synthetic-origin token
 * guard. No fake appSecret is written to config or passed to the SDK.
 */
const syntheticHostedAssertionProvider = {
  retrieveToken: async (_aud: string) => ({ value: HOSTED_SYNTHETIC_ASSERTION }),
};

// The SDK's built-in logger expands AxiosError.config, which would include the
// hosted Authorization header. Registry callers provide their established
// redacting logger; standalone/default factory use must fail safe instead.
const silentHostedLogger: Logger = {
  error: (..._msg: any[]) => {},
  warn: (..._msg: any[]) => {},
  info: (..._msg: any[]) => {},
  debug: (..._msg: any[]) => {},
  trace: (..._msg: any[]) => {},
};

export interface CreateDirectLarkClientOptions {
  appId: string;
  appSecret?: string;
  clientAssertion?: LarkClientAssertionConfig;
  domain?: any;
  logger?: Logger;
  httpInstance?: any;
  cache?: any;
  disableTokenCache?: boolean;
}

/**
 * Preserve the legacy direct SDK construction behind the same factory boundary.
 * This function never selects hosted transport implicitly and never retries or
 * adds rate limiting; those policies remain with their existing callers.
 */
export function createDirectLarkClient(options: CreateDirectLarkClientOptions): LarkClient {
  const { Client } = larkSdk();
  return new Client({
    appId: options.appId,
    ...larkCredentialParams({
      appId: options.appId,
      larkAppSecret: options.appSecret,
      clientAssertion: options.clientAssertion,
    }),
    ...(options.clientAssertion?.oauthBaseUrl ? { oauthBaseUrl: options.clientAssertion.oauthBaseUrl } : {}),
    domain: options.domain ?? larkSdk().Domain.Feishu,
    ...(options.logger ? { logger: options.logger } : {}),
    ...(options.httpInstance ? { httpInstance: options.httpInstance } : {}),
    ...(options.cache ? { cache: options.cache } : {}),
    ...(options.disableTokenCache !== undefined ? { disableTokenCache: options.disableTokenCache } : {}),
  });
}

export function createHostedLarkClient(options: CreateHostedLarkClientOptions): LarkClient {
  const platformUrl = normalizeHostedPlatformUrl(options.platformUrl, {
    allowLoopbackHttp: options.allowLoopbackHttp,
  });
  const credentialProvider = options.credentialProvider
    ?? (options.credentialRef
      ? createHostedFileCredentialProvider(options.credentialRef)
      : missingCredentialProvider);
  const binding = readPlatformBindingByUrl(platformUrl);
  const selectorOptions = {
    log: (event: Record<string, unknown>) => {
      const line = `[platform-origin] ${JSON.stringify(event)}`;
      if (options.logger) options.logger.warn(line);
      else console.warn(line);
    },
  };
  let originFailover = binding ? createPlatformOriginFailover(binding, selectorOptions) : undefined;
  const originFailoverProvider = () => {
    const latest = readPlatformBindingByUrl(platformUrl);
    if (!latest) {
      originFailover = undefined;
    } else if (originFailover) {
      originFailover.setCompanionOrigins(latest.companionOrigins ?? []);
    } else {
      originFailover = createPlatformOriginFailover(latest, selectorOptions);
    }
    return originFailover;
  };
  const adapter = createHostedAxiosAdapter({
    platformUrl,
    appId: options.appId,
    hostedBotId: options.hostedBotId,
    credentialProvider,
    generationProvider: options.generationProvider,
    onRecord: options.onRecord,
    tokenTerminations: options.tokenTerminations,
    originFailover,
    originFailoverProvider,
  });
  const upload = options.purpose === 'upload';
  const timeoutMs = options.timeoutMs ?? (upload ? 120_000 : 15_000);
  let httpInstance: any;
  if (upload) {
    const pool = createLarkUploadHttpPool(larkSdk(), { timeoutMs });
    // Hosted must not degrade to the direct shared SDK instance if the
    // interceptor/pool seam changes; fail closed instead.
    if (!pool) throw new Error('Hosted upload HTTP pool is unavailable');
    pool.instance.defaults.adapter = adapter;
    pool.instance.defaults.maxRedirects = 0;
    httpInstance = pool.instance;
  } else {
    httpInstance = createHostedHttpInstance(adapter, { timeoutMs });
  }
  const { Client, DefaultCache, Domain, LoggerLevel } = larkSdk();
  return new Client({
    appId: options.appId,
    clientAssertionProvider: syntheticHostedAssertionProvider,
    httpInstance,
    oauthBaseUrl: HOSTED_SYNTHETIC_OAUTH_BASE,
    // Per-client cache prevents appId-only SDK cache keys from crossing bots,
    // platforms, purposes or credential generations.
    cache: new DefaultCache(),
    domain: options.domain ?? Domain.Feishu,
    logger: options.logger ?? silentHostedLogger,
    loggerLevel: LoggerLevel.error,
  });
}

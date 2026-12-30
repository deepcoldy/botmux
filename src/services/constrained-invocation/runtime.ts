import type { InvocationResult } from './contract.js';
import { homedir } from 'node:os';
import { isAbsolute } from 'node:path';
import { applySessionOwnerEnv } from '../../utils/child-env.js';

/** Provider-neutral result contract for CLI-backed model-only inference. */
export type NativeInvocationOutput = Pick<InvocationResult, 'output' | 'configuredModel' | 'actualModel' | 'reasoningEffort' | 'usage' | 'usageSource' | 'startupMs'>;

export interface ModelOnlyRuntime {
  executable: string;
  authHome: string;
  ownerOpenId?: string;
  env?: NodeJS.ProcessEnv;
}

export class NativeInvocationError extends Error {
  constructor(message: string, readonly telemetry: NativeInvocationOutput) { super(message); }
}

const GATEWAY_ENV_KEYS = ['ANTHROPIC_BASE_URL', 'ANTHROPIC_AUTH_TOKEN', 'ANTHROPIC_CUSTOM_HEADERS'] as const;
const CLAUDE_PROVIDER_FLAG = /^CLAUDE_CODE_USE_[A-Z0-9_]+$/;

function isLoopbackGatewayUrl(value: string): boolean {
  try {
    const url = new URL(value);
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return false;
    if (url.username || url.password || url.search || url.hash) return false;
    const host = url.hostname.toLowerCase();
    return host === '127.0.0.1' || host === 'localhost';
  } catch {
    return false;
  }
}

function safeGatewayValue(key: string, value: unknown): value is string {
  if (typeof value !== 'string' || !value || value.length > 16_384) return false;
  if (key === 'ANTHROPIC_BASE_URL' && !isLoopbackGatewayUrl(value)) return false;
  if (key === 'ANTHROPIC_CUSTOM_HEADERS') return !/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/.test(value);
  return !/[\x00-\x1f\x7f]/.test(value);
}

/** Re-validate the narrow loopback gateway allowlist at the isolation boundary.
 * Unknown keys and non-zero provider switches are dropped rather than trusted. */
export function applyIsolatedGatewayEnv(
  env: NodeJS.ProcessEnv,
  gateway: Readonly<Record<string, string>> | null | undefined,
): NodeJS.ProcessEnv {
  if (!gateway) return env;
  for (const key of GATEWAY_ENV_KEYS) {
    const value = gateway[key];
    if (safeGatewayValue(key, value)) env[key] = value;
  }
  for (const [key, value] of Object.entries(gateway)) {
    if (CLAUDE_PROVIDER_FLAG.test(key) && value === '0') env[key] = '0';
  }
  return env;
}

export function isolatedModelEnv(
  home: string,
  source: NodeJS.ProcessEnv,
  owner?: string,
  gatewayEnv?: Readonly<Record<string, string>> | null,
): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const key of ['PATH', 'LANG', 'LC_ALL', 'TMPDIR', 'SSL_CERT_FILE', 'SSL_CERT_DIR', 'HTTPS_PROXY', 'HTTP_PROXY', 'ALL_PROXY', 'NO_PROXY', 'https_proxy', 'http_proxy', 'all_proxy', 'no_proxy']) {
    if (source[key]) env[key] = source[key];
  }
  env.HOME = home;
  applySessionOwnerEnv(env, owner);
  applyIsolatedGatewayEnv(env, gatewayEnv);
  return env;
}

const nativeKeys = new Set(['PATH', 'USER', 'LOGNAME', 'SHELL', 'LANG', 'TERM', 'TZ', 'KRB5CCNAME']);
const proxyKey = /^(?:HTTP|HTTPS|ALL|NO)_PROXY$/i;

/** Native business CLIs locate their own login under HOME. Only the agent's
 * state and temporary files move. Both guest and approved lanes start from
 * an empty environment, never the caller's login/session overrides. */
export function guestNativeEnv(
  source: NodeJS.ProcessEnv, tmp: string, gateway: Readonly<Record<string, string>> | null,
): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const key of Object.keys(source)) {
    if (/TOKEN|SECRET|PASSWORD|PASSWD|API_KEY|COOKIE/i.test(key)) continue;
    const proxy = proxyKey.test(key);
    if (!proxy && !nativeKeys.has(key) && !/^(?:LC_|XDG_)/.test(key)) continue;
    const value = source[key];
    if (value !== undefined && !(proxy && value.includes('@'))) env[key] = value;
  }
  env.HOME = source.HOME || homedir();
  if (!isAbsolute(env.HOME)) throw new Error('guest_home_invalid');
  env.TMPDIR = tmp;
  env.LARK_CLI_NO_PROXY_WARN = '1';
  env.NODE_NO_WARNINGS = '1';
  applyIsolatedGatewayEnv(env, gateway);
  applySessionOwnerEnv(env, undefined);
  return env;
}

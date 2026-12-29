import { lstatSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

/**
 * Generic, fail-closed support for a host-configured local loopback model
 * gateway (for example an enterprise Agent Plan forwarder). Only a narrow
 * allowlist of routing variables is ever returned; arbitrary host settings
 * and business credentials are never copied or forwarded.
 */
export interface AgentPlanGatewayEnv {
  ANTHROPIC_BASE_URL: string;
  ANTHROPIC_AUTH_TOKEN: string;
  ANTHROPIC_CUSTOM_HEADERS: string;
  [key: string]: string;
}

const MAX_SETTINGS_BYTES = 256 * 1024;
const MAX_HEADER_BYTES = 8 * 1024;
const MAX_HEADER_LINES = 64;
const MAX_TOKEN_LENGTH = 4096;
const MAX_URL_LENGTH = 2048;
const AGENT_PLAN_MODEL_PREFIX = 'agent-plan:0:';
const AGENT_PLAN_SLUG = /^[a-z0-9](?:[a-z0-9._-]{0,126}[a-z0-9])?$/;
const HEADER_NAME = /^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/;
const PROVIDER_HEADER = 'x-model-provider';
const PROVIDER_VALUE = 'AgentPlan';
const CLAUDE_PROVIDER_FLAG = /^CLAUDE_CODE_USE_[A-Z0-9_]+$/;

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

/** Only a plain HTTP(S) loopback origin without userinfo, query or fragment. */
export function isLoopbackGatewayUrl(raw: unknown): raw is string {
  if (typeof raw !== 'string') return false;
  const value = raw.trim();
  if (!value || value.length > MAX_URL_LENGTH || /[\x00-\x20\x7f]/.test(value)) return false;
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return false;
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return false;
  if (url.username || url.password || url.search || url.hash) return false;
  const host = url.hostname.toLowerCase();
  return host === '127.0.0.1' || host === 'localhost';
}

/** Validate the custom header block and require the Agent Plan provider marker. */
export function hasAgentPlanProviderHeader(raw: unknown): raw is string {
  if (typeof raw !== 'string' || !raw || raw.length > MAX_HEADER_BYTES) return false;
  if (/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/.test(raw)) return false;
  const lines = raw.split(/\r?\n/).filter(line => line.trim().length > 0);
  if (!lines.length || lines.length > MAX_HEADER_LINES) return false;
  let provider: string | undefined;
  for (const line of lines) {
    const colon = line.indexOf(':');
    if (colon <= 0) return false;
    const name = line.slice(0, colon).trim();
    const value = line.slice(colon + 1).trim();
    if (!HEADER_NAME.test(name) || !value || /[\r\n]/.test(value)) return false;
    if (name.toLowerCase() === PROVIDER_HEADER) {
      if (provider !== undefined) return false;
      provider = value;
    }
  }
  return provider === PROVIDER_VALUE;
}

function safeGatewayToken(raw: unknown): raw is string {
  return typeof raw === 'string'
    && raw.length > 0
    && raw.length <= MAX_TOKEN_LENGTH
    && !/[\s\x00-\x1f\x7f]/.test(raw);
}

/**
 * Project a parsed settings document to the only environment variables that may
 * cross the guest boundary. Any missing, malformed or conflicting provider
 * setting fails closed (returns null).
 */
export function parseAgentPlanGatewayEnv(settings: unknown): AgentPlanGatewayEnv | null {
  if (!isPlainObject(settings)) return null;
  const env = settings.env;
  if (!isPlainObject(env)) return null;
  if (!isLoopbackGatewayUrl(env.ANTHROPIC_BASE_URL)) return null;
  if (!safeGatewayToken(env.ANTHROPIC_AUTH_TOKEN)) return null;
  if (!hasAgentPlanProviderHeader(env.ANTHROPIC_CUSTOM_HEADERS)) return null;
  const out: AgentPlanGatewayEnv = {
    ANTHROPIC_BASE_URL: env.ANTHROPIC_BASE_URL.trim(),
    ANTHROPIC_AUTH_TOKEN: env.ANTHROPIC_AUTH_TOKEN,
    ANTHROPIC_CUSTOM_HEADERS: env.ANTHROPIC_CUSTOM_HEADERS,
  };
  for (const [key, value] of Object.entries(env)) {
    if (!CLAUDE_PROVIDER_FLAG.test(key)) continue;
    // A truthy cloud-provider switch would bypass the loopback Anthropic path.
    if (value !== '0') return null;
    out[key] = '0';
  }
  return out;
}

/** Read `<claude config dir>/settings.json` without following a symlink. */
export function readAgentPlanGatewayEnv(authHome: string): AgentPlanGatewayEnv | null {
  if (!authHome) return null;
  const settingsPath = join(authHome, 'settings.json');
  let stats: ReturnType<typeof lstatSync>;
  try {
    stats = lstatSync(settingsPath);
  } catch {
    return null;
  }
  if (!stats.isFile() || stats.size <= 0 || stats.size > MAX_SETTINGS_BYTES) return null;
  if (process.platform !== 'win32' && typeof process.getuid === 'function' && stats.uid !== process.getuid()) return null;
  if ((stats.mode & 0o022) !== 0) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(settingsPath, 'utf8'));
  } catch {
    return null;
  }
  return parseAgentPlanGatewayEnv(parsed);
}

/**
 * Controlled response-name aliases for `agent-plan:0:<slug>`.
 *
 * The gateway may report either the exact requested id, the bare slug, or a
 * normalized slug where a four-digit release tag immediately before a six-digit
 * snapshot date is dropped (for example `...-1214-261214` -> `...-261214`).
 * Only those exact, derived names are accepted; everything else stays fail-closed.
 */
export function agentPlanModelAliases(requested: string): readonly string[] {
  if (typeof requested !== 'string' || !requested.startsWith(AGENT_PLAN_MODEL_PREFIX)) return [];
  const slug = requested.slice(AGENT_PLAN_MODEL_PREFIX.length);
  if (!AGENT_PLAN_SLUG.test(slug)) return [];
  const aliases = new Set<string>([requested, slug]);
  const release = /^(.+)-(\d{4})-(\d{6})$/.exec(slug);
  if (release) aliases.add(`${release[1]}-${release[3]}`);
  return [...aliases];
}

/** Match only an exact Agent Plan alias, never an arbitrary or Anthropic model. */
export function matchesAgentPlanModel(requested: string, actual: string): boolean {
  if (typeof actual !== 'string' || !actual || actual.length > 128 || /[\s\x00-\x1f\x7f]/.test(actual)) return false;
  if (/^claude[-.]/i.test(actual)) return false;
  return agentPlanModelAliases(requested).includes(actual);
}

import { Buffer } from 'node:buffer';
import { loadBotConfigsCached } from '../../../bot-registry.js';
import { readGlobalConfig } from '../../../global-config.js';
import { readPluginRegistrySnapshot } from '../../../services/plugin-registry-store.js';
import { loopbackFetch } from '../../loopback-fetch.js';
import { readPluginSubstituteIntentToken } from '../card-actions/auth.js';
import { readResponseBodyLimited } from '../card-actions/gateway.js';
import { resolveEffectivePluginIds } from '../effective.js';
import {
  resolveRunningPluginServiceTarget,
  samePluginLoopbackTarget,
  type PluginLoopbackTarget,
} from '../webhooks/service-target.js';
import {
  parsePluginSubstituteIntentContribution,
  PLUGIN_SUBSTITUTE_INTENT_SCHEMA_VERSION,
} from './protocol.js';

const MAX_TEXT_LENGTH = 1_500;
const MAX_RESPONSE_BYTES = 1_024;
const MAX_CONCURRENT_REQUESTS = 4;
const TIMEOUT_MS = 2_500;
let activeRequests = 0;

export type SubstituteIntentReason =
  | 'classifier_ignore'
  | 'classifier_handle'
  | 'classifier_uncertain'
  | 'classifier_timeout'
  | 'classifier_unavailable'
  | 'classifier_invalid'
  | 'empty_or_long';

function resolveSelectedClassifier(
  larkAppId: string,
  pluginId: string,
  forbiddenPorts?: () => ReadonlySet<number>,
): { endpoint: string; target: PluginLoopbackTarget } | undefined {
  // Resolve live bindings and service identity both before sending text and
  // before accepting an ignore decision that could suppress delivery.
  try {
    const bot = loadBotConfigsCached({ strictRead: true }).find(candidate => candidate.larkAppId === larkAppId);
    if (bot?.substituteIntentPlugin !== pluginId
      || !resolveEffectivePluginIds(bot, readGlobalConfig({ fresh: true })).includes(pluginId)) return undefined;
    const record = readPluginRegistrySnapshot().plugins[pluginId];
    if (record?.id !== pluginId || !record.contributions?.service || !record.contributions.substituteIntent) {
      return undefined;
    }
    const { endpoint } = parsePluginSubstituteIntentContribution(record.contributions.substituteIntent);
    const target = resolveRunningPluginServiceTarget(pluginId, {
      readToken: readPluginSubstituteIntentToken,
      forbiddenPorts,
    });
    return target.ok ? { endpoint, target } : undefined;
  } catch {
    return undefined;
  }
}

export async function classifySubstituteIntent(
  larkAppId: string,
  pluginId: string,
  text: string,
  signal?: AbortSignal,
  options?: { forbiddenPorts?: () => ReadonlySet<number> },
): Promise<SubstituteIntentReason> {
  if (!text.trim() || text.length > MAX_TEXT_LENGTH) return 'empty_or_long';
  if (signal?.aborted) return 'classifier_timeout';
  if (activeRequests >= MAX_CONCURRENT_REQUESTS) return 'classifier_unavailable';
  const classifier = resolveSelectedClassifier(larkAppId, pluginId, options?.forbiddenPorts);
  if (!classifier) return 'classifier_unavailable';
  const { endpoint, target } = classifier;

  const body = JSON.stringify({ schemaVersion: PLUGIN_SUBSTITUTE_INTENT_SCHEMA_VERSION, text });
  const controller = new AbortController();
  const requestSignal = signal ? AbortSignal.any([controller.signal, signal]) : controller.signal;
  const timer = setTimeout(() => controller.abort(), TIMEOUT_MS);
  activeRequests += 1;
  try {
    const response = await loopbackFetch(`http://${target.host}:${target.port}${endpoint}`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${target.token}`,
        'content-type': 'application/json',
        'content-length': String(Buffer.byteLength(body)),
      },
      body,
      signal: requestSignal,
    });
    if (response.status !== 200) {
      await response.body?.cancel().catch(() => {});
      if (response.status === 504) return 'classifier_timeout';
      if (response.status === 422) return 'classifier_invalid';
      return 'classifier_unavailable';
    }
    try {
      const value: unknown = JSON.parse(await readResponseBodyLimited(response, MAX_RESPONSE_BYTES));
      if (requestSignal.aborted) return 'classifier_timeout';
      if (!value || typeof value !== 'object' || Array.isArray(value)
        || Object.keys(value).length !== 1 || !Object.hasOwn(value, 'action')) {
        return 'classifier_invalid';
      }
      switch ((value as { action: unknown }).action) {
        case 'ignore': {
          const current = resolveSelectedClassifier(larkAppId, pluginId, options?.forbiddenPorts);
          // The 2.5s deadline can expire during the response read or this
          // identity re-resolution. Never accept a stale ignore past the
          // deadline: report timeout so the caller keeps the original routing.
          if (requestSignal.aborted) return 'classifier_timeout';
          return current && current.endpoint === endpoint && samePluginLoopbackTarget(current.target, target)
            ? 'classifier_ignore'
            : 'classifier_unavailable';
        }
        case 'handle': return 'classifier_handle';
        case 'uncertain': return 'classifier_uncertain';
        default: return 'classifier_invalid';
      }
    } catch {
      return requestSignal.aborted ? 'classifier_timeout' : 'classifier_invalid';
    }
  } catch {
    return requestSignal.aborted ? 'classifier_timeout' : 'classifier_unavailable';
  } finally {
    clearTimeout(timer);
    activeRequests -= 1;
  }
}

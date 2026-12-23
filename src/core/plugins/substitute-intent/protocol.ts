import type { PluginSubstituteIntentContribution } from '../types.js';
import { validateStrictPluginHttpPath } from '../webhooks/protocol.js';

export const PLUGIN_SUBSTITUTE_INTENT_SCHEMA_VERSION = 1 as const;
export const PLUGIN_SUBSTITUTE_INTENT_ENDPOINT_ENV = 'BOTMUX_PLUGIN_SUBSTITUTE_INTENT_ENDPOINT';
export const PLUGIN_SUBSTITUTE_INTENT_TOKEN_ENV = 'BOTMUX_PLUGIN_SUBSTITUTE_INTENT_TOKEN';

export function parsePluginSubstituteIntentContribution(raw: unknown): PluginSubstituteIntentContribution {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error('invalid_plugin_substitute_intent');
  }
  const { schemaVersion, endpoint } = raw as Record<string, unknown>;
  if (schemaVersion !== PLUGIN_SUBSTITUTE_INTENT_SCHEMA_VERSION) {
    throw new Error('invalid_plugin_substitute_intent_schema');
  }
  const errorCode = 'invalid_plugin_substitute_intent_endpoint';
  const path = validateStrictPluginHttpPath(endpoint, { errorCode });
  // Keep the declaration literal so the plugin and the Dashboard's callback
  // reservation agree on the path even if either applies URL decoding.
  if (path.includes('%')) throw new Error(errorCode);
  return { schemaVersion, endpoint: path };
}

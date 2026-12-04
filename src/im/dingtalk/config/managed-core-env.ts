import { resolve, dirname, join } from 'node:path';
import { isNativeGatewayReservedEnvKey } from '../../../core/native-gateway-contract.js';
import { NATIVE_GATEWAY_CORE_ENV, NATIVE_GATEWAY_CUSTOMIZATION_DIR_ENV } from '../../../core/runtime-mode.js';
import {
  CORE_ONLY_FROZEN_LOOPBACK_ENV, MANAGED_CORE_NO_CLAIM_ENV, redactChildEnv,
  scrubClaudeSessionMarkerEnv, scrubSessionCliHomeEnv,
  scrubSessionTurnMarkerEnv, scrubWorkflowWorkerEnv,
} from '../../../utils/child-env.js';
import type { DingtalkManagedCoreSettings } from '../contract/runtime-config.js';

export interface DingtalkManagedCoreConfig {
  managedCore?: DingtalkManagedCoreSettings;
  secretEnv?: string;
}

/** No configuration/credential namespace from either IM may reach a worker.
 * This module is a pure environment projection, also usable by future probes. */
export function dingtalkManagedCoreEnvironment(
  config: DingtalkManagedCoreConfig,
  baseEnv: NodeJS.ProcessEnv = process.env,
): NodeJS.ProcessEnv {
  const settings = config.managedCore;
  if (!settings) throw new Error('dingtalk_managed_core_required');
  const env = redactChildEnv(baseEnv, config.secretEnv ? [config.secretEnv] : []);
  scrubSessionTurnMarkerEnv(env);
  scrubSessionCliHomeEnv(env);
  scrubClaudeSessionMarkerEnv(env);
  scrubWorkflowWorkerEnv(env);
  for (const key of Object.keys(env)) {
    if ((key.startsWith('BOTMUX_') && key !== 'BOTMUX_FENCED_RUN')
      || isNativeGatewayReservedEnvKey(key)
      || ['BOTS_CONFIG', 'SESSION_DATA_DIR', '__OWNER_OPEN_ID', 'WEB_EXTERNAL_PORT'].includes(key)) delete env[key];
  }
  return {
    ...env,
    BOTMUX_CORE_ONLY: '1',
    [NATIVE_GATEWAY_CORE_ENV]: '1',
    BOTMUX_CORE_SKIP_DOTENV: '1',
    BOTMUX_API_ONLY_BOT: settings.botId,
    BOTMUX_API_PORT: String(settings.port),
    BOTMUX_CORE_STATE_DIR: resolve(settings.stateDir),
    BOTMUX_CORE_CLI: settings.cli,
    BOTMUX_CORE_BACKEND: settings.backend,
    BOTMUX_CORE_WORKING_DIR: resolve(settings.workingDirectory),
    BOTMUX_CORE_BOT_CONFIG: '{}',
    ...(settings.model ? { BOTMUX_CORE_MODEL: settings.model } : {}),
    [NATIVE_GATEWAY_CUSTOMIZATION_DIR_ENV]: join(dirname(resolve(settings.stateDir)), 'customization'),
    ...CORE_ONLY_FROZEN_LOOPBACK_ENV,
    ...MANAGED_CORE_NO_CLAIM_ENV,
    // Distinct from fleet/Lark defaults and the WeCom managed-core range.
    BOTMUX_CORE_WEB_PROXY_BASE_PORT: '19800',
  };
}

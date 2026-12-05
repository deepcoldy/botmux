import { realpathSync } from 'node:fs';
import { fetchDaemonIpc } from '../../../core/daemon-ipc-auth.js';
import { nativeGatewaySourceIdentityPath } from '../../../core/native-gateway-contract.js';
import type { DingtalkManagedCoreSettings } from '../contract/runtime-config.js';
import type { DingtalkManagedCoreHandle } from './managed-core.js';
import { boundedJson } from '../protocol/http.js';

export async function proveDingtalkCore(
  settings: DingtalkManagedCoreSettings,
  handle: DingtalkManagedCoreHandle,
  request: typeof fetchDaemonIpc = fetchDaemonIpc,
): Promise<{ bootId: string; binding: string }> {
  const response = await request(settings.port, nativeGatewaySourceIdentityPath(), {
    signal: AbortSignal.timeout(10_000), redirect: 'error',
  }, handle.credential);
  if (!response.ok) throw new Error('dingtalk_core_identity_unconfirmed');
  const identity = await boundedJson(response);
  if (identity.ok !== true || identity.coreOnly !== true || identity.pid !== handle.pid
    || identity.coreBotId !== settings.botId || typeof identity.bootInstanceId !== 'string'
    || !identity.bootInstanceId || typeof identity.processStart !== 'string' || !identity.processStart) {
    throw new Error('dingtalk_core_identity_mismatch');
  }
  return { bootId: identity.bootInstanceId, binding: JSON.stringify([settings.botId, realpathSync(settings.stateDir)]) };
}

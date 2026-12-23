import type { TrustedCaller } from '../types.js';
import type { DaemonSession } from './types.js';
import { getBot, getBotBrand } from '../bot-registry.js';
import { capabilityOn, credentialSourceOf } from '../services/trigger-user-auth.js';
import { queryTriggerUserAuthStatus } from '../services/trigger-user-auth-status.js';
import { projectToolCredentialHealth, type ToolNoticeReason } from '../services/credential-health.js';
import { modelCredentialHealthStore } from './credential-recovery.js';
import { sendUserMessage } from '../im/lark/client.js';
import { t, localeForBot } from '../i18n/index.js';
import { BoundedMap } from '../utils/bounded-map.js';
import { executionDisplayTurnId } from './session-execution-activity.js';

const checked = new BoundedMap<string, number>(256);
/** An advisory read for the exact admitted requester, never a login/refresh or an admission gate. */
export async function preflightRequesterAuth(ds: DaemonSession, seams: {
  query?: typeof queryTriggerUserAuthStatus;
  notify?: typeof sendUserMessage;
  config?: ReturnType<typeof getBot>['config'];
  claim?: (app: string, user: string, tool: string, reason: ToolNoticeReason) => boolean;
  resolve?: (app: string, user: string, tool: string) => void;
  now?: () => number;
  caller?: TrustedCaller;
  turnId?: string;
} = {}): Promise<void> {
  const init = ds.initConfig; const turnId = seams.turnId ?? init?.turnId;
  const active = ds.activeInteractiveTurn;
  const candidate = seams.caller ?? (active && active.turnId === turnId ? active.caller : init?.trustedCaller);
  const caller = candidate ? { ...candidate } : undefined;
  const generation = ds.workerGeneration; const appId = ds.larkAppId; const chatId = ds.chatId;
  if (!turnId || caller?.senderType !== 'user' || caller.source === 'schedule_creator'
    || caller.requestLarkAppId !== appId || !caller.requestUserOpenId?.startsWith('ou_')) return;
  const sameCaller = (value: TrustedCaller | undefined) => value?.senderType === 'user'
    && value.requestLarkAppId === appId && value.requestUserOpenId === caller.requestUserOpenId
    && value.source !== 'schedule_creator';
  const local = (capability: 'bytecloud' | 'lark-user') => {
    const cfg = seams.config ?? getBot(appId).config;
    return capabilityOn(cfg.triggerUserAuth, capability) && credentialSourceOf(cfg.triggerUserAuth, capability) === 'local';
  };
  if (!local('bytecloud') && !local('lark-user')) return;
  const now = seams.now?.() ?? Date.now(); const key = JSON.stringify([appId, caller.requestUserOpenId]);
  if (checked.get(key) !== undefined && now - checked.get(key)! < 60_000) return;
  checked.set(key, now);
  const status = await (seams.query ?? queryTriggerUserAuthStatus)({ appId, openId: caller.requestUserOpenId, brand: getBotBrand(appId) });
  const current = () => {
    const live = ds.activeInteractiveTurn;
    return ds.larkAppId === appId && ds.chatId === chatId && ds.session.status === 'active'
      && ds.initConfig === init && ds.workerGeneration === generation
      && executionDisplayTurnId(ds) === turnId
      && (live ? live.turnId === turnId && sameCaller(live.caller) : sameCaller(init?.trustedCaller));
  };
  if (!current()) return;
  const view = projectToolCredentialHealth(status, now);
  for (const [tool, capability] of [['bytedcli', 'bytecloud'], ['lark-cli', 'lark-user']] as const) {
    if (!current()) return;
    const value = view.tools[tool];
    if (!local(capability)) continue;
    if (value.state === 'authorized') {
      const resolve = seams.resolve ?? ((app, user, name) => modelCredentialHealthStore().resolveToolLogin(app, user, name));
      resolve(appId, caller.requestUserOpenId, tool);
    }
    if (value.state !== 'needs-login' && !value.expiringSoon) continue;
    const claim = seams.claim ?? ((app, user, name, reason) => modelCredentialHealthStore().claimToolNotice(app, user, name, reason));
    if (!claim(appId, caller.requestUserOpenId, tool, value.state === 'needs-login' ? 'needs-login' : 'expiring')) continue;
    await (seams.notify ?? sendUserMessage)(appId, caller.requestUserOpenId,
      t('credential_health.tool_warning', { tool }, localeForBot(appId)));
  }
}

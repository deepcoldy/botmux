import type { TrustedCaller } from '../types.js';
import type { DaemonSession } from './types.js';
import { getBot, getBotBrand } from '../bot-registry.js';
import { capabilityOn, credentialSourceOf } from '../services/trigger-user-auth.js';
import { queryTriggerUserAuthStatus } from '../services/trigger-user-auth-status.js';
import { projectToolCredentialHealth, type ToolNotice, type ToolNoticeReason } from '../services/credential-health.js';
import { modelCredentialHealthStore } from './credential-recovery.js';
import { sendUserMessage } from '../im/lark/client.js';
import { t, localeForBot } from '../i18n/index.js';
import { logger } from '../utils/logger.js';
import { BoundedMap } from '../utils/bounded-map.js';
import { executionDisplayTurnId } from './session-execution-activity.js';
import { readCliAuthEpoch } from '../services/cli-auth-epoch.js';

const checked = new BoundedMap<string, number>(256);
/** An advisory read for the exact admitted requester, never a login/refresh or an admission gate. */
export async function preflightRequesterAuth(ds: DaemonSession, seams: {
  query?: typeof queryTriggerUserAuthStatus;
  notify?: typeof sendUserMessage;
  config?: ReturnType<typeof getBot>['config'];
  claim?: (app: string, user: string, tool: string, reason: ToolNoticeReason) => ToolNotice | undefined;
  failed?: (app: string, user: string, tool: string, reason: ToolNoticeReason, claimed: ToolNotice) => void;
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
  const authEpoch = readCliAuthEpoch(caller.requestUserOpenId);
  const status = await (seams.query ?? queryTriggerUserAuthStatus)({ appId, openId: caller.requestUserOpenId, brand: getBotBrand(appId) });
  const current = () => {
    const live = ds.activeInteractiveTurn;
    // A revocation during the query makes its answer stale.
    return readCliAuthEpoch(caller.requestUserOpenId!) === authEpoch
      && ds.larkAppId === appId && ds.chatId === chatId && ds.session.status === 'active'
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
    if (value.state === 'needs-login' && !modelCredentialHealthStore().hadToolLogin(appId, caller.requestUserOpenId, tool)) continue;
    const reason: ToolNoticeReason = value.state === 'needs-login' ? 'needs-login' : 'expiring';
    const claim = seams.claim ?? ((app, user, name, why) => modelCredentialHealthStore().claimToolNotice(app, user, name, why));
    const claimed = claim(appId, caller.requestUserOpenId, tool, reason);
    if (!claimed) continue;
    try {
      // The uuid names this notice, so a retry after a lost response is deduped by Feishu.
      await (seams.notify ?? sendUserMessage)(appId, caller.requestUserOpenId,
        t('credential_health.tool_warning', { tool }, localeForBot(appId)), 'text',
        JSON.stringify(['tool-notice', appId, caller.requestUserOpenId, tool, reason, claimed.at]));
    } catch (error) {
      logger.warn(`Tool login notice for ${tool} was not sent: ${String(error)}`);
      // Recording the retry marker is best-effort bookkeeping. A storage failure
      // here must not escape the loop and skip the remaining tool, nor replace
      // the original send error; the notice then falls back to the regular cadence.
      try {
        const failed = seams.failed ?? ((app, user, name, why, notice) => modelCredentialHealthStore().toolNoticeFailed(app, user, name, why, notice));
        failed(appId, caller.requestUserOpenId, tool, reason, claimed);
      } catch (recordError) {
        logger.warn(`Tool login retry marker for ${tool} was not recorded: ${String(recordError)}`);
      }
    }
  }
}

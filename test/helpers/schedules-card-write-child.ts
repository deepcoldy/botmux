import { createDaemonClient } from '../../src/dashboard/daemon-internal-client.js';
import {
  handleSchedulesCardAction,
  SCHEDULES_ACTION_DELIVERY,
} from '../../src/im/lark/schedules-card.js';

const [dashboardUrl, appId, targetPosition, secret] = process.argv.slice(2);
if (!dashboardUrl || !appId || !targetPosition || !secret) throw new Error('missing child arguments');
const owner = 'ou_shared_admin';

const result = await handleSchedulesCardAction(
  {
    operator: { open_id: owner },
    action: { value: {
      action: SCHEDULES_ACTION_DELIVERY,
      invoker_open_id: owner,
      schedule_id: 'sch_cross_process',
      target_position: targetPosition,
      dashboard_scope: 'global',
    } },
    context: { open_message_id: `om_${appId}` },
  } as any,
  appId,
  {
    createClient: (callerAppId: string) => createDaemonClient({
      dashboardUrl,
      appId: callerAppId,
      secret,
      retries: 0,
      skipBackoffSleep: true,
      timeoutMs: 10_000,
    }),
    getOwnerOpenId: () => owner,
    locale: 'zh',
    nowMs: () => Date.parse('2026-06-09T12:00:00.000Z'),
  },
);

console.log(JSON.stringify({
  appId,
  targetPosition,
  hasCard: Boolean(result.card),
  toastType: result.toast?.type,
  toastContent: result.toast?.content,
}));

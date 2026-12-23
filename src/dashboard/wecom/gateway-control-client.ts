import { createDaemonClient } from '../daemon-internal-client.js';
import {
  WECOM_GATEWAY_CONTROL_PATHS,
  wecomScheduleFailure,
  type WecomControlResult,
  type WecomOnboardingTipsRequest,
  type WecomScheduleControlRequest,
  type WecomScheduleResult,
  type WecomSessionControlRequest,
} from '../../im/wecom/contract/gateway-control.js';

/**
 * Dashboard-side clients of the gateway control server. Each request is signed
 * with the dashboard secret and sent to the loopback port the gateway
 * published in its runtime record; `secret` overrides the key in tests.
 */

function gatewayClient(port: number, secret?: string) {
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error('invalid_control_port');
  }
  return createDaemonClient({ dashboardUrl: `http://127.0.0.1:${port}`, appId: 'wecom-host-control', secret });
}

export async function requestWecomSessionControl(input: WecomSessionControlRequest & {
  port: number;
}, secret?: string): Promise<WecomControlResult> {
  const { port, ...body } = input;
  const response = await gatewayClient(port, secret).request({
    method: 'POST', path: WECOM_GATEWAY_CONTROL_PATHS.sessionControl, body, timeoutMs: 30000,
  });
  return response.body as WecomControlResult;
}

export async function requestWecomOnboardingTips(input: WecomOnboardingTipsRequest & {
  port: number;
}, secret?: string): Promise<boolean> {
  const { port, ...body } = input;
  const response = await gatewayClient(port, secret).request({
    method: 'POST', path: WECOM_GATEWAY_CONTROL_PATHS.onboardingTips, body, retries: 0,
  });
  return response.status === 200 && (response.body as { ok?: boolean })?.ok === true;
}

export async function requestWecomSchedule(input: WecomScheduleControlRequest & {
  port: number;
}, secret?: string): Promise<WecomScheduleResult> {
  const { port, ...body } = input;
  try {
    const response = await gatewayClient(port, secret).request({
      method: 'POST', path: WECOM_GATEWAY_CONTROL_PATHS.schedules, body, retries: 0,
    });
    const result = response.body as WecomScheduleResult;
    if (response.status === 200 && result?.ok === true
      && (body.request.action !== 'create' || (typeof result.task?.id === 'string' && result.task.id))) return result;
    if (result?.ok === false && response.status >= 400 && response.status < 500 && response.status !== 408) {
      if (result.error === 'unauthorized' || result.error === 'stale_instance') {
        return { ok: false, error: 'wecom_schedule_unavailable' };
      }
      if (response.status === 400 || response.status === 409) return wecomScheduleFailure(body.request, result.error);
    }
  } catch { /* A transport failure can follow a committed change. Never retry a write. */ }
  return wecomScheduleFailure(body.request);
}

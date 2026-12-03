import { fetchDaemonIpc } from '../../../core/daemon-ipc-auth.js';
import {
  EXPECTED_CORE_BOOT_HEADER, NATIVE_GATEWAY_TRIGGER_PATH,
  nativeGatewayTriggerResultPath, nativeGatewayInterruptPath,
} from '../../../core/native-gateway-contract.js';
import type { TriggerRequest, TriggerResponse } from '../../../services/trigger-types.js';
import { boundedJson } from '../protocol/http.js';

export interface DingtalkCore {
  trigger(request: TriggerRequest): Promise<TriggerResponse>;
  result(sessionId: string, triggerId: string): Promise<TriggerResponse>;
  interrupt(sessionId: string, triggerId: string): Promise<void>;
}
export class DingtalkCoreRejectedError extends Error {
  constructor(readonly status: number) { super('dingtalk_core_request_rejected'); }
}

/** The launcher must prove this dedicated core's boot identity before constructing
 * the client. No fallback to the machine-wide Dashboard secret or remote URL. */
export class DingtalkHttpCore implements DingtalkCore {
  private readonly port: number;
  constructor(private readonly options: {
    url: string;
    bootId: string;
    credential: string;
    signal?: AbortSignal;
    request?: typeof fetchDaemonIpc;
  }) {
    const url = new URL(options.url);
    if (url.protocol !== 'http:' || url.hostname !== '127.0.0.1' || !url.port
      || url.username || url.password || url.pathname !== '/' || url.search || url.hash
      || !options.bootId || !/^[A-Za-z0-9_-]{43,256}$/.test(options.credential)) {
      throw new Error('dingtalk_invalid_core_binding');
    }
    this.port = Number(url.port);
  }
  private async json(path: string, body?: unknown): Promise<TriggerResponse> {
    let response: Response;
    try {
      response = await (this.options.request ?? fetchDaemonIpc)(this.port, path, {
        method: body === undefined ? 'GET' : 'POST',
        redirect: 'error', signal: this.options.signal
          ? AbortSignal.any([this.options.signal, AbortSignal.timeout(15_000)]) : AbortSignal.timeout(15_000),
        headers: { 'content-type': 'application/json', [EXPECTED_CORE_BOOT_HEADER]: this.options.bootId },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      }, this.options.credential);
    } catch { throw new Error('dingtalk_core_unavailable'); }
    if (!response.ok) {
      await response.body?.cancel().catch(() => {});
      if (response.status >= 400 && response.status < 500 && ![408, 429].includes(response.status)) {
        throw new DingtalkCoreRejectedError(response.status);
      }
      throw new Error('dingtalk_core_unavailable');
    }
    return await boundedJson(response) as unknown as TriggerResponse;
  }
  trigger(request: TriggerRequest): Promise<TriggerResponse> { return this.json(NATIVE_GATEWAY_TRIGGER_PATH, request); }
  result(session: string, trigger: string): Promise<TriggerResponse> {
    return this.json(nativeGatewayTriggerResultPath(session, trigger));
  }
  async interrupt(session: string, trigger: string): Promise<void> {
    const response = await this.json(nativeGatewayInterruptPath(session, trigger), {});
    if (!response.ok) throw new Error('dingtalk_core_interrupt_unconfirmed');
  }
}

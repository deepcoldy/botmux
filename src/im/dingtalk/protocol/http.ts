import { DingtalkDeliveryUncertainError, DingtalkRequestRejectedError, type DingtalkChannel } from './types.js';

/** Bounded streaming read: response.text() would allocate unbounded input first. */
export async function boundedJson(response: Response, limit = 1024 * 1024): Promise<Record<string, unknown>> {
  const reader = response.body?.getReader();
  if (!reader) throw new DingtalkDeliveryUncertainError();
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    while (true) {
      const next = await reader.read();
      if (next.done) break;
      size += next.value.byteLength;
      if (size > limit) throw new DingtalkDeliveryUncertainError();
      if (next.value.byteLength) chunks.push(next.value);
    }
    const value: unknown = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error();
    return value as Record<string, unknown>;
  } catch {
    void reader.cancel().catch(() => {});
    throw new DingtalkDeliveryUncertainError();
  } finally { reader.releaseLock(); }
}

/** Sending POST may have succeeded even if the response is missing/malformed/5xx. */
export async function postDingtalkJson(
  request: typeof fetch,
  url: string,
  body: unknown,
  token?: string,
  signal?: AbortSignal,
  channel?: DingtalkChannel,
): Promise<Record<string, unknown>> {
  let response: Response;
  try {
    response = await request(url, {
      method: 'POST', redirect: 'error',
      signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(15_000)]) : AbortSignal.timeout(15_000),
      headers: {
        'content-type': 'application/json',
        ...(token ? { 'x-acs-dingtalk-access-token': token } : {}),
      },
      body: JSON.stringify(body),
    });
  } catch { throw new DingtalkDeliveryUncertainError(); }
  if (response.status >= 400 && response.status < 500) {
    let platformCode: string | undefined;
    try {
      const { code } = await boundedJson(response, 16 * 1024);
      if (typeof code === 'string' && code.length > 0 && code.length <= 128 && !/[^A-Za-z0-9._-]/.test(code)) platformCode = code;
    } catch {}
    throw new DingtalkRequestRejectedError(response.status, channel, platformCode);
  }
  if (!response.ok) {
    await response.body?.cancel().catch(() => {});
    throw new DingtalkDeliveryUncertainError();
  }
  return boundedJson(response);
}

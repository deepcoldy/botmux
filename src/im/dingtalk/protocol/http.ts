import { DingtalkDeliveryUncertainError, DingtalkRequestRejectedError } from './types.js';

/** Bounded streaming read: response.text() would allocate unbounded input first. */
export async function boundedJson(response: Response): Promise<Record<string, unknown>> {
  const reader = response.body?.getReader();
  if (!reader) throw new DingtalkDeliveryUncertainError();
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    while (true) {
      const next = await reader.read();
      if (next.done) break;
      size += next.value.byteLength;
      if (size > 1024 * 1024) throw new DingtalkDeliveryUncertainError();
      chunks.push(next.value);
    }
    const value: unknown = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error();
    return value as Record<string, unknown>;
  } catch {
    await reader.cancel().catch(() => {});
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
    await response.body?.cancel().catch(() => {});
    throw new DingtalkRequestRejectedError(response.status);
  }
  if (!response.ok) {
    await response.body?.cancel().catch(() => {});
    throw new DingtalkDeliveryUncertainError();
  }
  return boundedJson(response);
}

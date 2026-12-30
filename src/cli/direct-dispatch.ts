import { parseDispatchLaunchOperation, type DispatchLaunchOperationV1 } from '../core/dispatch-launch-contract.js';

type DirectDispatchResult =
  | { ok: true; operation: DispatchLaunchOperationV1 }
  | { ok: false; errorCode: string; message: string; uncertain: boolean };

async function observeDirectDispatch(post: () => Promise<Response>): Promise<DirectDispatchResult> {
  try {
    const response = await post();
    const body = await response.json().catch(() => undefined) as {
      ok?: boolean; operation?: unknown; error?: string; errorCode?: string; message?: string;
    } | undefined;
    if (response.ok && body?.ok === true) return { ok: true, operation: parseDispatchLaunchOperation(body.operation) };
    const errorCode = body?.errorCode ?? body?.error ?? 'DIRECT_DISPATCH_FAILED';
    return {
      ok: false, errorCode, message: body?.message ?? body?.error ?? `HTTP ${response.status}`,
      uncertain: response.status >= 500 || errorCode === 'INTERNAL_ERROR' || (response.ok && !body),
    };
  } catch (error) {
    return { ok: false, errorCode: 'DIRECT_DISPATCH_UNCONFIRMED',
      message: error instanceof Error ? error.message : String(error), uncertain: true };
  }
}

/** Repeat an uncertain observation once using the caller's frozen dispatchId and source turn. */
export async function requestDirectDispatch(post: () => Promise<Response>): Promise<DirectDispatchResult> {
  const first = await observeDirectDispatch(post);
  if (first.ok || !first.uncertain) return first;
  const retry = await observeDirectDispatch(post);
  // A turn change can reject this request after the previous request already forked.
  return retry.ok ? retry : { ...retry, uncertain: true };
}

/**
 * Delivery/acknowledgement semantics for the legacy TMates retirement outbox.
 * Dependency-injected so every IM surface shares the same rules without pulling
 * daemon or client code into the session-store / Dashboard module graphs.
 */
export async function deliverLegacyTMatesNoticeWithFallback(opts: {
  /** Ordinary topic/chat reply. An empty string means nothing was posted. */
  primary: () => Promise<string>;
  /** Optional owner-direct fallback used when the ordinary reply is suppressed/fails. */
  fallback?: () => Promise<string>;
  /** Remove only the pending notification marker, never the permanent residual. */
  acknowledge: () => void;
  /** Delivery and acknowledgement failures are logged by the caller, never rethrown. */
  onError: (error: unknown) => void;
}): Promise<'delivered' | 'pending'> {
  const attempt = async (send: (() => Promise<string>) | undefined): Promise<string> => {
    if (!send) return '';
    try { return (await send()).trim(); }
    catch (error) { opts.onError(error); return ''; }
  };

  let messageId = await attempt(opts.primary);
  if (!messageId) messageId = await attempt(opts.fallback);
  if (!messageId) return 'pending';
  try { opts.acknowledge(); }
  catch (error) { opts.onError(error); }
  return 'delivered';
}

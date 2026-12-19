/** Cache a reliable install-layout success, but never a transient negative probe. */
export function createAutoUpdateSupportResolver(options: {
  probe: () => boolean;
  now?: () => number;
  negativeTtlMs?: number;
}): () => boolean {
  const now = options.now ?? Date.now;
  const negativeTtlMs = options.negativeTtlMs ?? 30_000;
  let supported = false;
  let retryAfter = Number.NEGATIVE_INFINITY;

  return () => {
    if (supported) return true;
    const current = now();
    if (current < retryAfter) return false;
    let next = false;
    try { next = options.probe(); } catch { /* retry after the negative TTL */ }
    if (next) {
      supported = true;
      return true;
    }
    retryAfter = current + negativeTtlMs;
    return false;
  };
}

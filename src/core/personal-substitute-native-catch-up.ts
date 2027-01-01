/** Oldest question a native user-token poller still answers. Shared by the
 * durable read position and the bounded retention of unprobed lookback topics. */
export const NATIVE_CATCH_UP_MS = 30 * 60_000;

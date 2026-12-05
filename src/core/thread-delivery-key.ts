/** Serialize first delivery across Feishu and connector ingress for the same anchor. */
export function threadDeliveryKey(appId: string, scope: 'chat' | 'thread', anchor: string): string {
  return `\u0000thread-delivery:${appId}:${scope}:${anchor}`;
}

/** Acquired inside turn admission, before the owner lock, while publishing a new session. */
export function entryCreationKey(appId: string, anchor: string): string {
  return `\u0000entry-creation:${appId}:${anchor}`;
}
